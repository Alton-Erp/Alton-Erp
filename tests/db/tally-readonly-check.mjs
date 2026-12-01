import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { test } from 'node:test'

import { PGlite } from '@electric-sql/pglite'

const migrations = new URL('../../supabase/migrations/', import.meta.url)
const guid = '7e591c08-ef40-4a21-bff2-3b1a20b26ad8'
const counts = { ledger: 1, voucher: 1, stock_item: 1, stock_group: 1 }
const fixture = Object.keys(counts).map((kind) => ({
  kind, source_id: kind + '-guid', name: kind === 'voucher' ? 'INV/01' : 'Fixture ' + kind,
  category: kind === 'voucher' ? 'Sales' : null,
  voucher_date: kind === 'voucher' ? '2026-06-01' : null,
  details: kind === 'voucher' ? { party: 'Sample Party', narration: 'Voucher detail', ledger_entries: [] } : {},
}))

test('Tally snapshot publication, retries and company authorization', async () => {
  const db = new PGlite()
  try {
    await db.exec(await readFile(new URL('../../supabase/tests/local_supabase_shim.sql', import.meta.url), 'utf8'))
    for (const file of (await readdir(migrations)).filter((name) => name.endsWith('.sql') && name < '20261011').sort()) {
      await db.exec(await readFile(new URL(file, migrations), 'utf8'))
    }
    await db.exec(await readFile(new URL('20261231091400_tally_readonly.sql', migrations), 'utf8'))
    const [reader, ordinary, other] = Array.from({ length: 3 }, () => randomUUID())
    await db.exec(`
      insert into public.companies (legal_name, display_name, company_code) values ('Other Inc', 'Other Inc', 'OTHER');
      insert into auth.users (id, email) values
        ('${reader}', 'reader@example.test'), ('${ordinary}', 'ordinary@example.test'), ('${other}', 'other@example.test');
      update public.profiles p set company_id = c.id, is_active = true
      from public.companies c
      where p.id in ('${reader}', '${ordinary}', '${other}')
        and c.company_code = case when p.id = '${other}' then 'OTHER' else 'ALTON' end;
      insert into public.user_roles (user_id, company_id, role_id)
      select p.id, p.company_id, r.id from public.profiles p cross join public.roles r
      where p.id in ('${reader}', '${other}') and r.code = 'SUPER_ADMIN';
    `)

    async function request(role, user, sql, params = []) {
      await db.exec('begin')
      try {
        await db.query("select set_config('request.jwt.claim.sub', $1, true)", [user ?? ''])
        await db.exec(`set local role ${role}`)
        const { rows } = await db.query(sql, params)
        await db.exec('commit')
        return rows[0].result
      } catch (error) {
        await db.exec('rollback')
        throw error
      }
    }
    const ingest = (action, run, payload, role = 'service_role') =>
      request(role, reader, 'select public.tally_sync($1, $2, $3, $4) as result', [action, guid, run, JSON.stringify(payload)])
    const browse = (user = reader, options = {}) => request(options.role ?? 'authenticated', user,
      'select public.tally_browse($1, $2, $3, $4, $5, $6, $7) as result',
      [options.kind ?? 'voucher', options.query ?? '', options.from ?? null, null, 0, options.id ?? null, options.snapshot ?? null])
    const first = randomUUID()
    const second = randomUUID()
    const start = { coverage_end: '2027-03-31' }
    const finish = { batches: 1, counts }
    const batch = { number: 1, rows: fixture }

    await assert.rejects(ingest('begin', first, start, 'authenticated'), { code: '42501' })
    await assert.rejects(browse(ordinary), { code: '42501' })
    await assert.rejects(browse(null, { role: 'anon' }), { code: '42501' })
    await assert.rejects(request('authenticated', reader, 'select * from private.tally_records'), { code: '42501' })
    assert.equal((await ingest('begin', first, start)).status, 'running')
    assert.equal((await ingest('begin', first, start)).status, 'running')
    await assert.rejects(ingest('begin', second, start), { code: '55000' })
    await assert.rejects(ingest('batch', first, { number: 1, rows: [
      { ...fixture[1], voucher_date: '2025-03-31' },
    ] }), { code: '22023' })
    await ingest('batch', first, batch)
    await ingest('batch', first, batch)
    await assert.rejects(ingest('batch', first, { ...batch, rows: [fixture[0]] }), { code: '55000' })
    assert.equal((await browse()).snapshot, null)
    await assert.rejects(ingest('finish', first, { batches: 2, counts }), { code: '22023' })
    await assert.rejects(ingest('finish', first, { batches: 1, counts: { ...counts, voucher: 2 } }), { code: '22023' })
    assert.deepEqual(await ingest('finish', first, finish), { status: 'complete', counts })
    assert.deepEqual(await ingest('finish', first, finish), { status: 'complete', counts })

    const page = await browse(reader, { query: 'sample party', from: '2026-04-01' })
    assert.equal(page.snapshot, first)
    assert.equal(page.total, 1)
    assert.equal(page.rows[0].details.narration, undefined)
    assert.equal((await browse(reader, { from: '2026-07-01' })).total, 0)
    assert.equal((await browse(reader, { kind: 'stock_item' })).total, 1)
    assert.equal((await browse(reader, { id: 'voucher-guid', snapshot: first })).record.details.narration, 'Voucher detail')
    assert.equal((await browse(other)).total, 0)
    assert.equal((await browse(other, { id: 'voucher-guid' })).record, null)

    await ingest('begin', second, start)
    await ingest('batch', second, batch)
    await ingest('fail', second, {})
    assert.equal((await browse()).snapshot, first)
    assert.equal((await browse()).latest_status, 'failed')
    const replacement = randomUUID()
    await ingest('begin', replacement, start)
    await ingest('batch', replacement, { number: 1, rows: fixture.map((row) => ({ ...row, name: 'Updated' })) })
    await ingest('finish', replacement, finish)
    assert.deepEqual(await browse(reader, { snapshot: first }), { changed: true })
    assert.equal((await browse()).rows[0].name, 'Updated')
    const { rows } = await db.query('select count(*)::int as count from private.tally_records')
    assert.equal(rows[0].count, 4)
  } finally {
    await db.close()
  }
})
