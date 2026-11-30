// BOM list bulk Activate / Deactivate (migration 20261231091200): INACTIVE status, preview, all-or-nothing apply, skips, blocked
// reasons (archived, drafts, validation, one active version per product), permissions, company isolation, idempotency, audit, no
// effect on stock / existing orders, inactive BOMs not used for new production, guard, counts, rollback.
//
//   npm run test:db:bom-bulk-status
//
// Local PGlite database only (throwaway, in memory). One committed transaction per call, as the app does.

import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { PGlite } from '@electric-sql/pglite'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const read = (p) => readFile(p, 'utf8')
const migDir = path.join(root, 'supabase', 'migrations')
const NAME = '20261231091200_bom_bulk_status'
const db = new PGlite()
await db.exec(await read(path.join(root, 'supabase', 'tests', 'local_supabase_shim.sql')))
const files = (await readdir(migDir)).filter((x) => x.endsWith('.sql')).sort()
for (const f of files.filter((x) => x < `${NAME}.sql`)) await db.exec(await read(path.join(migDir, f)))
let suite = await read(path.join(root, 'supabase', 'tests', 'stage7_e2e_verification.sql'))
suite = suite.slice(0, suite.lastIndexOf('\ndo $$'))
await db.exec(suite)
const flowFailed = (await db.query('select name from rls_test.results where not passed')).rows
if (flowFailed.length) { console.error('✗ end-to-end flow failed:', flowFailed.map((r) => r.name).join('; ')); process.exit(1) }
await db.exec('commit')
console.log(`✓ migrations before ${NAME} applied, end-to-end business flow`)

let failed = 0
let passed = 0
const ok = (name, cond, detail = '') => {
  if (cond) passed++
  else failed++
  console.log(`  ${cond ? '✓' : '✗'} ${name}${cond ? '' : ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)?.slice(0, 900)}`}`)
}
const val = async (sql, params) => { await db.exec('reset role'); return Object.values((await db.query(sql, params)).rows[0] ?? {})[0] }
const rows = async (sql, params) => { await db.exec('reset role'); return (await db.query(sql, params)).rows }
async function request(user, sql, params) {
  await db.exec('reset role')
  await db.exec('begin')
  try {
    if (user) {
      await db.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: await (async () => (await db.query(`select rls_test.id($1)::text as i`, [user])).rows[0].i)(), role: 'authenticated' })])
      await db.exec('set local role authenticated')
    } else await db.exec('set local role anon')
    const r = await db.query(sql, params)
    await db.exec('commit')
    return { value: Object.values(r.rows[0] ?? {})[0] }
  } catch (e) {
    try { await db.exec('rollback') } catch { /* ended */ }
    return { error: e.message }
  }
}
const as = async (user, sql, params) => { const r = await request(user, sql, params); if (r.error) throw new Error(`${sql.slice(0, 90)}… → ${r.error}`); return r.value }
const op = (sql, params) => as('op', sql, params)
const A = await val(`select rls_test.id('company_a')::text`)
const B = await val(`select rls_test.id('company_b')::text`)
const W1 = await val(`select rls_test.id('w1')::text`)
const OP = await val(`select rls_test.id('op')::text`)
const today = await val(`select rls_test.today()::text`)

const migration = await read(path.join(migDir, `${NAME}.sql`))
await db.exec(migration)
await db.exec(migration)
console.log(`✓ ${NAME} applied (twice)`)

// ---- Fixtures ----------------------------------------------------------------------------------------------------------------------------------
let n = 0
const product = (type, unit = 'PCS', user = 'op', company = A) => as(user, `insert into public.products (company_id, sku, product_name, product_type, default_source_type, base_unit,
    status, standard_cost, gst_rate, hsn_code) values ($1, $2, $3, $4, 'IN_HOUSE', $5, 'ACTIVE', 10, 18, '6910') returning id`, [company, `BS-${++n}`, `Bulk status ${n}`, type, unit])
const item = (p, q) => ({ component_product_id: p, quantity_required: q, unit: null, wastage_percentage: 0 })
const save = (fg, items, from = today, user = 'op') => as(user, `select public.production_save_bom(null, $1, $3::date, null, 1, null, $2::jsonb, gen_random_uuid())`, [fg, JSON.stringify(items), from])
const activateOne = (id) => op(`select public.production_bom_activate($1, null)`, [id])
const RAW = await product('RAW_MATERIAL', 'KG')
await db.exec('reset role')
await db.query(`select private.post_movement($1, 'OPENING_STOCK', private.ensure_batch($1, $2, 'IN_HOUSE', null, null, null, 10, 'OPENING', null, $3, private.production_v2_default_location($3), false),
  private.production_v2_default_location($3), 1000, 10, 'OPENING', 'OPEN-BS', null, 'Opening stock', null, now(), 'OPENING', null)`, [A, RAW, W1])
const fgs = []
const boms = []
for (let i = 0; i < 4; i++) {
  const fg = await product('FINISHED_GOOD')
  const b = await save(fg, [item(RAW, 2)])
  await activateOne(b.bom_id)
  fgs.push(fg)
  boms.push(b.bom_id)
}
const [F1, F2] = fgs
const [B1, B2, B3, B4] = boms
const FD = await product('FINISHED_GOOD')
const DRAFT = (await save(FD, [item(RAW, 1)])).bom_id
const FA = await product('FINISHED_GOOD')
const ARCH = (await save(FA, [item(RAW, 1)])).bom_id
await activateOne(ARCH)
await op(`select public.production_bom_action($1, 'ARCHIVE', 'Old design')`, [ARCH])
const FB = await product('FINISHED_GOOD', 'PCS', 'b_op', B)
const RB = await product('RAW_MATERIAL', 'KG', 'b_op', B)
const BOM_B = (await save(FB, [item(RB, 1)], today, 'b_op')).bom_id
await as('b_op', `select public.production_bom_activate($1, null)`, [BOM_B])
// An existing production order on B1 (before any status change).
const O1 = (await op(`select public.production_order_v2_save(null, $1::jsonb, gen_random_uuid())`, [JSON.stringify({ product_id: F1, planned_quantity: 5, production_date: today, warehouse_id: W1 })])).order_id
const orderSnap = () => val(`select md5(o.bom_id::text || o.status || coalesce((select string_agg(to_jsonb(m)::text, '|' order by m.id) from public.production_order_materials m
  where m.production_order_id = o.id), '')) from public.production_orders o where o.id = $1`, [O1])
const orderBefore = await orderSnap()
const stockSnap = () => val(`select md5(coalesce((select string_agg(to_jsonb(t)::text, '|' order by t.id) from public.inventory_transactions t), '')
  || coalesce((select string_agg(to_jsonb(x)::text, '|' order by x.id) from public.inventory_balances x), '')
  || coalesce((select string_agg(to_jsonb(r)::text, '|' order by r.id) from public.stock_reservations r), ''))`)
const statusOf = async (ids) => (await rows(`select id::text, status from public.boms where id = any($1::uuid[]) order by id`, [ids])).map((r) => `${r.id}:${r.status}`).join(',')

const preview = (ids, target, user = 'op') => request(user, `select public.bom_bulk_status_preview($1::uuid[], $2)`, [ids, target])
const apply = (ids, target, note = null, key = crypto.randomUUID(), user = 'op') => request(user, `select public.bom_bulk_status_apply($1::uuid[], $2, $3, $4::uuid)`, [ids, target, note, key])
const lineOf = (p, id) => p.value.lines.find((l) => l.bom_id === id)

// ---- Deactivate --------------------------------------------------------------------------------------------------------------------------------
console.log('\nDeactivate')
const mixed = [B1, B2, DRAFT, ARCH, BOM_B]
const pv = await preview(mixed, 'INACTIVE')
ok('preview: active BOMs will be deactivated; draft, archived and another company\'s BOM are blocked with reasons; nothing changed',
  pv.value?.summary?.update === 2 && pv.value.summary.blocked === 3 && lineOf(pv, DRAFT).reason.includes('Not active (draft)')
  && lineOf(pv, ARCH).reason.includes('Archived') && lineOf(pv, BOM_B).reason === 'BOM not found in your company.' && lineOf(pv, BOM_B).sku === null
  && (await statusOf([B1, B2])).split(',').every((x) => x.endsWith(':APPROVED')), pv)
const statusBefore = await statusOf([B1, B2, DRAFT, ARCH])
const stockBefore = await stockSnap()
const bad = await apply(mixed, 'INACTIVE')
ok('apply with blocked BOMs: refused, each blocked BOM named with its reason, nothing changed (transaction rolled back)',
  /Nothing was changed: 3 of the selected BOMs cannot be deactivated/.test(bad.error ?? '') && /Not active \(draft\)/.test(bad.error) && /Archived/.test(bad.error)
  && /Unknown BOM: BOM not found in your company/.test(bad.error) && (await statusOf([B1, B2, DRAFT, ARCH])) === statusBefore
  && (await val(`select count(*)::int from public.audit_logs where action = 'production.bom_deactivated'`)) === 0, bad)
ok('company B\'s BOM unchanged by company A\'s attempt', (await val(`select status from public.boms where id = $1`, [BOM_B])) === 'APPROVED')
const key1 = crypto.randomUUID()
const d1 = await apply([B1, B2, B3], 'INACTIVE', 'Design frozen', key1)
ok('deactivate 3 active BOMs: all INACTIVE in one call', !d1.error && d1.value.updated === 3 && d1.value.skipped === 0
  && (await statusOf([B1, B2, B3])).split(',').every((x) => x.endsWith(':INACTIVE')), d1)
const d1again = await apply([B1, B2, B3], 'INACTIVE', 'Design frozen', key1)
ok('idempotent: the same request again returns the first result and writes nothing more', d1again.value?.batch_id === d1.value.batch_id && d1again.value?.updated === 3
  && (await val(`select count(*)::int from public.audit_logs where action = 'production.bom_deactivated'`)) === 3)
const d2 = await apply([B1, B4], 'INACTIVE')
ok('already inactive BOMs are skipped, the others updated (1 updated, 1 skipped)', !d2.error && d2.value.updated === 1 && d2.value.skipped === 1
  && lineOf({ value: d2.value }, B1).reason === 'Already inactive.', d2)
const aud = (await rows(`select actor_user_id::text as actor, event_timestamp, metadata from public.audit_logs where action = 'production.bom_deactivated' and resource_id = $1`, [B2]))[0]
ok('audit: previous status, new status, user, time and note per BOM', aud?.metadata?.previous_status === 'APPROVED' && aud.metadata.new_status === 'INACTIVE'
  && aud.actor === OP && aud.event_timestamp !== null && aud.metadata.note === 'Design frozen' && aud.metadata.bulk_batch_id === d1.value.batch_id, aud)
ok('audit: one batch entry with the counts', (await val(`select count(*)::int from public.audit_logs where action = 'production.bom_bulk_status' and resource_id = $1
  and (metadata ->> 'updated')::int = 3`, [d1.value.batch_id])) === 1)
ok('no stock, ledger, reservation or lot cost changed', stockBefore === await stockSnap())

// ---- Production safeguards ---------------------------------------------------------------------------------------------------------------------
console.log('\nProduction')
ok('inactive BOMs are not used for new production orders (no active BOM for the product)', (await val(`select (private.production_v2_active_bom($1, $2)).id`, [A, F2])) === null)
const newOrder = await request('op', `select public.production_order_v2_save(null, $1::jsonb, gen_random_uuid())`, [JSON.stringify({ product_id: F2, planned_quantity: 1, production_date: today, warehouse_id: W1 })])
ok('a new production order for a product whose only BOM is inactive is refused', /has no active BOM/.test(newOrder.error ?? ''), newOrder)
ok('products.has_bom follows (false while the only BOM is inactive)', (await val(`select has_bom from public.products where id = $1`, [F2])) === false)
ok('the existing production order keeps its BOM version and material snapshot', orderBefore === await orderSnap())
const done = await request('op', `select public.production_order_v2_complete($1, $2::jsonb, gen_random_uuid())`, [O1, JSON.stringify({ actual_quantity: 5, production_date: today })])
ok('the existing order can still be completed with its original (now inactive) BOM', !done.error && done.value.status === 'COMPLETED', done)

// ---- Guard ---------------------------------------------------------------------------------------------------------------------------------------
await db.exec('reset role')
let g1 = null
try { await db.query(`update public.boms set status = 'DRAFT' where id = $1`, [B2]) } catch (e) { g1 = e.message }
let g2 = null
try { await db.query(`update public.boms set output_quantity = 5 where id = $1`, [B2]) } catch (e) { g2 = e.message }
ok('guard: an inactive BOM is immutable and cannot go back to draft', /can only be activated again or archived/.test(g1 ?? '') && /cannot be changed/.test(g2 ?? ''), { g1, g2 })
const edit = await request('op', `select public.production_save_bom($1, $2, rls_test.today(), null, 1, null, $3::jsonb, gen_random_uuid())`, [B2, F2, JSON.stringify([item(RAW, 3)])])
ok('its components cannot be edited (a new version is needed)', /Only draft BOMs can be edited/.test(edit.error ?? ''), edit)

// ---- Activate ------------------------------------------------------------------------------------------------------------------------------------
console.log('\nActivate')
const a1 = await apply([B2], 'APPROVED', 'Back in use')
ok('reactivate an inactive BOM: APPROVED again; used for new production again; has_bom true', !a1.error && a1.value.updated === 1
  && (await val(`select status from public.boms where id = $1`, [B2])) === 'APPROVED' && (await val(`select (private.production_v2_active_bom($1, $2)).id::text`, [A, F2])) === B2
  && (await val(`select has_bom from public.products where id = $1`, [F2])) === true, a1)
ok('audit: reactivation recorded with previous and new status', (await val(`select metadata ->> 'previous_status' from public.audit_logs where action = 'production.bom_reactivated' and resource_id = $1`, [B2])) === 'INACTIVE')
const skipA = await preview([B2], 'APPROVED')
ok('already active BOMs are skipped', skipA.value.summary.skip === 1 && lineOf(skipA, B2).reason === 'Already active.')
const blockedA = await preview([ARCH, DRAFT], 'APPROVED')
ok('archived BOMs are never activated; drafts go through review and approval', lineOf(blockedA, ARCH).action === 'BLOCKED' && /Archived BOMs cannot be activated/.test(lineOf(blockedA, ARCH).reason)
  && /Not approved yet \(draft\)/.test(lineOf(blockedA, DRAFT).reason), blockedA)
// Existing validation: a component made inactive blocks reactivation.
await op(`update public.products set status = 'INACTIVE' where id = $1`, [RAW]).catch(async () => { await db.exec('reset role'); await db.query(`update public.products set status = 'INACTIVE' where id = $1`, [RAW]) })
const inval = await preview([B3], 'APPROVED')
ok('reactivation follows the existing BOM validation (inactive component → blocked with its message)', lineOf(inval, B3).action === 'BLOCKED' && /component .* is inactive/i.test(lineOf(inval, B3).reason), inval)
const invalApply = await apply([B3, B1], 'APPROVED')
ok('…and the whole batch is refused, nothing activated', /Nothing was changed/.test(invalApply.error ?? '') && (await val(`select status from public.boms where id = $1`, [B1])) === 'INACTIVE', invalApply)
await db.exec('reset role')
await db.query(`update public.products set status = 'ACTIVE' where id = $1`, [RAW])
// One active version per product: v2 of F3 is active; reactivating v1 (overlapping) is blocked.
const v2F3 = (await op(`select public.production_new_bom_version($1, gen_random_uuid())`, [B3])).bom_id
await activateOne(v2F3)
const overlap = await preview([B3], 'APPROVED')
ok('one active version per product: reactivating v1 while v2 is active for an overlapping period is blocked', lineOf(overlap, B3).action === 'BLOCKED'
  && /Version 2 of this product is active for an overlapping period/.test(lineOf(overlap, B3).reason), overlap)
await apply([v2F3], 'INACTIVE')
const both = await preview([B3, v2F3], 'APPROVED')
ok('two inactive versions of the same product selected together: blocked (activate one at a time)', both.value.summary.blocked === 2
  && both.value.lines.every((l) => /also selected for an overlapping period/.test(l.reason)), both)
const one = await apply([v2F3], 'APPROVED')
ok('…activating one of them works', !one.error && (await val(`select status from public.boms where id = $1`, [v2F3])) === 'APPROVED', one)
// Archiving an inactive BOM is still possible (existing action).
const arch = await request('op', `select public.production_bom_action($1, 'ARCHIVE', 'No longer made')`, [B4])
ok('an inactive BOM can still be archived (existing action)', !arch.error && (await val(`select status from public.boms where id = $1`, [B4])) === 'ARCHIVED', arch)

// ---- Permissions, isolation, input -----------------------------------------------------------------------------------------------------------
console.log('\nPermissions')
const roleWith = async (has, hasNot) => val(`select r.code from public.roles r
  where (select count(*) from public.role_permissions rp join public.permissions p on p.id = rp.permission_id where rp.role_id = r.id and p.code = any($1::text[])) = cardinality($1::text[])
    and not exists (select 1 from public.role_permissions rp join public.permissions p on p.id = rp.permission_id where rp.role_id = r.id and p.code = any($2::text[]))
  order by r.code limit 1`, [has, hasNot])
let uid = 0
const addUser = async (key, role) => {
  const id = `e7e5c800-0000-4000-8000-0000000000f${++uid}`
  await db.exec(`reset role;
    insert into rls_test.ids (key, id) values ('${key}', '${id}');
    insert into auth.users (id, email) values ('${id}', '${key}@e7.example.invalid');
    update public.profiles set company_id = rls_test.id('company_a'), is_active = true, full_name = '${key}' where id = '${id}';
    insert into public.user_roles (user_id, company_id, role_id) values ('${id}', rls_test.id('company_a'), (select id from public.roles where code = '${role}'))`)
}
const UPDATER = await roleWith(['production_bom.update'], ['production_bom.approve'])
const READER = await roleWith(['production_bom.read'], ['production_bom.update', 'production_bom.approve'])
if (UPDATER) {
  await addUser('bs_upd', UPDATER)
  const deny = await apply([B2], 'APPROVED', null, crypto.randomUUID(), 'bs_upd')
  ok(`a ${UPDATER} user (no production_bom.approve) cannot activate`, /production_bom\.approve|not allowed/i.test(deny.error ?? ''), deny)
}
if (READER) {
  await addUser('bs_read', READER)
  const deny = await apply([B2], 'INACTIVE', null, crypto.randomUUID(), 'bs_read')
  const denyPv = await preview([B2], 'INACTIVE', 'bs_read')
  ok(`a ${READER} user (read only) can neither deactivate nor preview`, /production_bom\.update|not allowed/i.test(deny.error ?? '') && Boolean(denyPv.error), { deny, denyPv })
}
const anon = await apply([B2], 'INACTIVE', null, crypto.randomUUID(), null)
ok('anonymous callers are refused', Boolean(anon.error), anon)
const bTry = await apply([B2], 'INACTIVE', null, crypto.randomUUID(), 'b_op')
ok('company B cannot deactivate company A\'s BOM (not found, nothing changed)', /BOM not found in your company/.test(bTry.error ?? '') && (await val(`select status from public.boms where id = $1`, [B2])) === 'APPROVED', bTry)
const noIds = await apply([], 'INACTIVE')
const badTarget = await apply([B2], 'ARCHIVED')
ok('input: empty selection and unknown target are refused', /Select at least one BOM/.test(noIds.error ?? '') && /Choose Activate or Deactivate/.test(badTarget.error ?? ''), { noIds, badTarget })
const tooMany = await request('op', `select public.bom_bulk_status_preview(array(select gen_random_uuid() from generate_series(1, 2001)), 'INACTIVE')`)
ok('at most 2000 BOMs per call', /At most 2000/.test(tooMany.error ?? ''), tooMany)
const grants = await val(`select count(*)::int from information_schema.routine_privileges where routine_schema = 'public'
  and routine_name in ('bom_bulk_status_preview', 'bom_bulk_status_apply', 'bom_status_counts') and grantee in ('anon', 'public', 'service_role')`)
ok('RPCs are granted to signed-in users only', grants === 0)

// ---- Counts ---------------------------------------------------------------------------------------------------------------------------------------
const counts = await as('op', `select public.bom_status_counts()`)
const direct = await rows(`select status, count(*)::int as n from public.boms where company_id = $1 group by status`, [A])
const dc = Object.fromEntries(direct.map((r) => [r.status, r.n]))
ok('status counts per company (all, active, inactive, archived …) match the table', counts.ALL === direct.reduce((s, r) => s + r.n, 0) && counts.APPROVED === (dc.APPROVED ?? 0)
  && counts.INACTIVE === (dc.INACTIVE ?? 0) && counts.ARCHIVED === (dc.ARCHIVED ?? 0) && counts.INACTIVE > 0, { counts, dc })
const bCounts = await as('b_op', `select public.bom_status_counts()`)
ok('company B counts only its own BOMs', bCounts.ALL === 1 && bCounts.APPROVED === 1, bCounts)

// ---- Rollback -------------------------------------------------------------------------------------------------------------------------------------
const down = await read(path.join(root, 'supabase', 'rollback', `${NAME}_down.sql`))
let refused = null
try { await db.exec(down) } catch (e) { refused = e.message }
ok('rollback is refused while INACTIVE BOMs exist', /INACTIVE BOMs exist/.test(refused ?? ''), refused)
await db.close()
const db2 = new PGlite()
await db2.exec(await read(path.join(root, 'supabase', 'tests', 'local_supabase_shim.sql')))
for (const f of files.filter((x) => x < `${NAME}.sql`)) await db2.exec(await read(path.join(migDir, f)))
const src = async () => (await db2.query(`select prosrc from pg_proc where proname = 'guard_bom_write'`)).rows[0].prosrc
const con = async () => (await db2.query(`select pg_get_constraintdef(oid) as d from pg_constraint where conrelid = 'public.boms'::regclass and contype = 'c' and pg_get_constraintdef(oid) ilike '%PENDING_APPROVAL%'`)).rows.map((r) => r.d).join('|')
const before = [await src(), await con()]
await db2.exec(migration)
await db2.exec(down)
ok('rollback restores the guard and the original status rule exactly, and drops the RPCs', JSON.stringify([await src(), await con()]) === JSON.stringify(before)
  && (await db2.query(`select count(*)::int as n from pg_proc where proname in ('bom_bulk_status_apply', 'bom_bulk_status_preview', 'bom_status_counts')`)).rows[0].n === 0)
await db2.exec(migration)
ok('re-apply after rollback', (await db2.query(`select count(*)::int as n from pg_proc where proname = 'bom_bulk_status_apply'`)).rows[0].n === 1)
await db2.close()

console.log(`\n${failed === 0 ? '✓' : '✗'} BOM bulk status check: ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
