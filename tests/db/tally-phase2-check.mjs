import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { PGlite } from '@electric-sql/pglite'

const migrations = new URL('../../supabase/migrations/', import.meta.url)
const guid = '7e591c08-ef40-4a21-bff2-3b1a20b26ad8'
const scope = 'vouchers'
const month = '2025-04-01'
const end = '2025-04-30'

function voucher(id, master, alter, details = {}) {
  return {
    source_id: id, name: id, category: 'Sales', kind: 'voucher', record_date: '2025-04-21',
    master_id: String(master), alter_id: String(alter),
    details: { cancelled: false, optional: false, ledger_entries: [{ ledger: 'Sales', amount: '1.01' },
      { ledger: 'Cash', amount: '-1.01' }], inventory_entries: [], ...details },
  }
}

test('Phase 2 Tally transfer and permissions', async (t) => {
  const db = new PGlite()
  await db.exec(await readFile(new URL('../../supabase/tests/local_supabase_shim.sql', import.meta.url), 'utf8'))
  for (const file of (await readdir(migrations)).filter((f) => f.endsWith('.sql') && f < '20261011').sort()) {
    await db.exec(await readFile(new URL(file, migrations), 'utf8'))
  }
  for (const file of ['20261231091400_tally_readonly.sql', '20261231091500_tally_phase2.sql']) {
    await db.exec(await readFile(new URL(file, migrations), 'utf8'))
  }
  const [admin, accountant, regular, foreign] = Array.from({ length: 4 }, () => randomUUID())
  await db.exec(`
    insert into public.companies (legal_name, display_name, company_code) values ('Other', 'Other', 'FOREIGN');
    insert into auth.users (id, email) values
      ('${admin}', 'admin@example.test'), ('${accountant}', 'accounts@example.test'),
      ('${regular}', 'regular@example.test'), ('${foreign}', 'foreign@example.test');
    update public.profiles p set company_id = c.id, is_active = true from public.companies c
    where c.company_code = case when p.id = '${foreign}' then 'FOREIGN' else 'ALTON' end;
    insert into public.user_roles (user_id, company_id, role_id)
    select p.id, p.company_id, r.id from public.profiles p
    join public.roles r on r.code = case when p.id = '${accountant}' then 'ACCOUNTS_MANAGER' else 'SUPER_ADMIN' end
    where p.id in ('${admin}', '${accountant}', '${foreign}');
  `)

  async function request(role, user, sql, params = []) {
    await db.exec('begin')
    try {
      await db.query("select set_config('request.jwt.claim.sub', $1, true)", [user ?? ''])
      await db.exec(`set local role ${role}`)
      const { rows } = await db.query(sql, params)
      await db.exec('commit')
      return rows[0]?.result
    } catch (error) {
      await db.exec('rollback')
      throw error
    }
  }
  const send = (payload, options = {}) => request(options.role ?? 'service_role', options.user,
    'select public.tally_v2_transfer($1,$2,$3,$4) as result',
    [options.guid ?? guid, options.nonce ?? randomUUID(), options.timestamp ?? Math.floor(Date.now() / 1000), JSON.stringify(payload)])
  const state = () => send({ action: 'state', scope })
  const view = (name = 'day_book', user = admin, options = {}) => request(options.role ?? 'authenticated', user,
    'select public.tally_v2_browse($1,$2,$3,$4,0,$5,$6,$7) as result',
    [name, month, end, options.query ?? '', options.revision ?? null, options.export ?? false, options.id ?? null])
  function prepare(rows, manifest, target = scope) {
    const base = { scope: target, transfer: randomUUID() }
    return {
      begin: { ...base, action: 'begin', manifest: { ...manifest, parts: rows.length ? 1 : 0, count: rows.length } },
      part: rows.length ? { ...base, action: 'part', number: 1, rows } : null,
      commit: { ...base, action: 'commit' },
    }
  }
  async function stage(plan) {
    assert.equal((await send(plan.begin)).status, 'staged')
    if (plan.part) assert.equal((await send(plan.part)).status, 'staged')
  }
  const first = voucher('a', 1, 40)
  const boundary = voucher('b', 2, 40)
  const duplicate = prepare([first, boundary], { mode: 'incremental', revision: '0', upper: '40' })

  try {
    await t.test('blocks direct mutation, anonymous access, wrong source and replay', async () => {
      await assert.rejects(send({ action: 'state', scope }, { role: 'authenticated', user: admin }), { code: '42501' })
      await assert.rejects(send({ action: 'state', scope }, { guid: randomUUID() }), { code: '42501' })
      await assert.rejects(send({ action: 'state', scope }, { timestamp: 0 }), { code: '22023' })
      await assert.rejects(view('day_book', regular), { code: '42501' })
      await assert.rejects(view('day_book', null, { role: 'anon' }), { code: '42501' })
      await assert.rejects(request('authenticated', admin, 'delete from private.tally_v2_records'), { code: '42501' })
      const nonce = randomUUID()
      assert.equal((await send({ action: 'state', scope }, { nonce })).status, 'ready')
      assert.equal((await send({ action: 'state', scope }, { nonce })).status, 'replay')
    })

    await t.test('publishes complete batches atomically and handles equal AlterIDs and repeats', async () => {
      assert.equal((await send(duplicate.begin)).status, 'staged')
      assert.equal((await send(duplicate.commit)).status, 'invalid_transfer')
      await send(duplicate.part)
      assert.equal((await view()).total, 0)
      assert.equal((await state()).checkpoint, '0')
      assert.equal((await send(duplicate.part)).status, 'staged')
      assert.equal((await send({ ...duplicate.part, rows: [first] })).status, 'transfer_conflict')
      assert.equal((await send(duplicate.commit)).status, 'complete')
      assert.equal((await send(duplicate.commit)).status, 'complete')
      assert.equal((await view()).total, 2)
      assert.equal((await state()).checkpoint, '40')
      assert.equal((await view('day_book', foreign)).total, 0)
      const overlap = prepare([first, boundary], { mode: 'incremental', revision: '1', upper: '40' })
      await stage(overlap)
      await send(overlap.commit)
      assert.equal((await state()).revision, '1')
    })

    await t.test('rejects obsolete revisions, replaces allocations and retains cancelled records', async () => {
      const stale = prepare([first], { mode: 'incremental', revision: '1', upper: '40' })
      await stage(stale)
      const changed = voucher('a', 1, 41, { cancelled: true, ledger_entries: [] })
      const plan = prepare([changed], { mode: 'incremental', revision: '1', upper: '41' })
      await stage(plan)
      assert.equal((await send(plan.commit)).status, 'complete')
      assert.equal((await send(stale.commit)).status, 'stale')
      const published = await view('day_book', admin, { id: 'a' })
      assert.equal(published.rows[0].details.cancelled, true)
      assert.deepEqual(published.rows[0].details.ledger_entries, [])
      assert.equal((await state()).checkpoint, '41')
    })

    await t.test('tracks historical evidence and requires it for deletion or reset', async () => {
      const cancelled = voucher('a', 1, 41, { cancelled: true, ledger_entries: [] })
      const plan = prepare([cancelled, boundary], { mode: 'month', revision: '2', upper: '41', month })
      await stage(plan)
      await send(plan.commit)
      assert.equal((await state()).coverage[month].reconciled, false)
      const reset = prepare([], { mode: 'incremental', revision: '3', upper: '20' })
      await stage(reset)
      assert.equal((await send(reset.commit)).status, 'recovery')
      const surviving = voucher('a', 1, 5)
      const incomplete = prepare([surviving], { mode: 'reconcile', revision: '4', upper: '5', through: end })
      await stage(incomplete)
      assert.equal((await send(incomplete.commit)).status, 'invalid_transfer')
      assert.equal((await view()).total, 2)
      const evidence = { [month]: { count: 1, negative: '-1.01', positive: '1.01', unpriced: 0, unknown_status: 0 } }
      const full = prepare([surviving], { mode: 'reconcile', revision: '4', upper: '5', through: end, evidence })
      await stage(full)
      assert.equal((await send(full.commit)).status, 'complete')
      assert.equal((await view()).total, 1)
      assert.equal((await view()).status, 'verified')
      assert.equal((await state()).checkpoint, '5')
      assert.equal((await state()).recovery, false)
    })

    await t.test('requires granular access, export permission and independent report period', async () => {
      await assert.rejects(view('cash_flow', accountant), { code: '42501' })
      await assert.rejects(view('tax', accountant), { code: '42501' })
      await assert.rejects(view('day_book', accountant, { export: true }), { code: '42501' })
      await assert.rejects(request('authenticated', accountant, 'select public.tally_v2_request_recovery()'), { code: '42501' })
      assert.equal((await view('day_book', accountant)).total, 1)
      const target = `report:trial_balance:${month}:${end}`
      const row = { ...first, kind: 'report', record_date: null, details: { closing_debit: '-12.05' } }
      const unverified = prepare([row], { mode: 'replace', revision: '0',
        qualification: { status: 'verified', observed_from: month, observed_to: '2025-05-01' } }, target)
      await stage(unverified)
      assert.equal((await send(unverified.commit)).status, 'invalid_transfer')
      assert.equal((await view('trial_balance', accountant)).status, 'unavailable')
      const verified = prepare([row], { mode: 'replace', revision: '0',
        qualification: { status: 'verified', observed_from: month, observed_to: end } }, target)
      await stage(verified)
      await send(verified.commit)
      assert.equal((await view('trial_balance', accountant)).rows[0].details.closing_debit, '-12.05')
      assert.equal((await view('trial_balance', admin, { export: true })).total, 1)
      assert.deepEqual(await view('trial_balance', admin, { revision: 'old' }), { changed: true })
      assert.equal((await view('dashboard', accountant)).financial.trial_balance, true)
      assert.equal((await view('dashboard', accountant)).financial.cash_flow, undefined)
    })
    await t.test('identity reconciliation invalidates coverage without deleting data', async () => {
      const before = await state()
      assert.equal((await send({ action: 'audit', scope, revision: before.revision, digest: before.identity_digest })).status, 'audited')
      assert.equal((await state()).last_audit.matched, true)
      assert.equal((await view()).status, 'verified')
      assert.equal((await send({ action: 'audit', scope, revision: before.revision, digest: '0'.repeat(64) })).status, 'audited')
      assert.equal((await state()).last_audit.matched, false)
      assert.equal((await view()).status, 'unreconciled')
      assert.equal((await view()).total, 1)
    })
    await t.test('counts rejected authenticated requests against the shared rate limit', async () => {
      const nonce = randomUUID()
      assert.equal((await send({ action: 'invalid', scope }, { nonce })).status, 'invalid_transfer')
      assert.equal((await send({ action: 'state', scope }, { nonce })).status, 'replay')
      await db.exec(`
        insert into private.tally_v2_requests (company_id, nonce)
        select s.company_id, gen_random_uuid() from private.tally_sources s cross join generate_series(1, 240)
      `)
      assert.equal((await state()).status, 'rate_limited')
    })
    await t.test('rollback restores the Phase 1 RPC and preserves its data structures', async () => {
      await db.exec(await readFile(new URL('../../supabase/rollback/20261231091500_tally_phase2_down.sql', import.meta.url), 'utf8'))
      const result = await request('authenticated', accountant, "select public.tally_browse('voucher') as result")
      assert.equal(result.total, 0)
      const { rows } = await db.query("select to_regclass('private.tally_v2_records') as phase2, to_regclass('private.tally_records') as phase1")
      assert.equal(rows[0].phase2, null)
      assert.equal(rows[0].phase1, 'private.tally_records')
    })
  } finally {
    await db.close()
  }
})
