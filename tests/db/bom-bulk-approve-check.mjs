// Bulk Approve & Activate from the BOM list (migration 20261231091300): drafts and pending BOMs approved through the existing activation
// (validation, permissions, segregation of duties, version rules, approval metadata, audit), inactive ones reactivated, approved ones
// skipped, rejected / archived blocked; all or nothing; idempotency; company isolation; no stock or order changes; costing; Return to
// Inventory flags; deactivation unchanged; rollback.
//
//   npm run test:db:bom-bulk-approve
//
// Local PGlite database only (throwaway, in memory). One committed transaction per call, as the app does.

import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { PGlite } from '@electric-sql/pglite'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const read = (p) => readFile(p, 'utf8')
const migDir = path.join(root, 'supabase', 'migrations')
const NAME = '20261231091300_bom_bulk_approve_activate'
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
    status, standard_cost, gst_rate, hsn_code) values ($1, $2, $3, $4, 'IN_HOUSE', $5, 'ACTIVE', 10, 18, '6910') returning id`, [company, `BA-${++n}`, `Bulk approve ${n}`, type, unit])
const item = (p, q, extra = {}) => ({ component_product_id: p, quantity_required: q, unit: null, wastage_percentage: 0, ...extra })
const save = (fg, items, user = 'op') => as(user, `select public.production_save_bom(null, $1, rls_test.today(), null, 1, null, $2::jsonb, gen_random_uuid())`, [fg, JSON.stringify(items)])
const RAW = await product('RAW_MATERIAL', 'KG')

await db.exec('reset role')
await db.query(`select private.post_movement($1, 'OPENING_STOCK', private.ensure_batch($1, $2, 'IN_HOUSE', null, null, null, 10, 'OPENING', null, $3, private.production_v2_default_location($3), false),
  private.production_v2_default_location($3), 5000, 10, 'OPENING', 'OPEN-BA', null, 'Opening stock', null, now(), 'OPENING', null)`, [A, RAW, W1])
const preview = (ids, target = 'APPROVED', user = 'op') => request(user, `select public.bom_bulk_status_preview($1::uuid[], $2)`, [ids, target])
const apply = (ids, target = 'APPROVED', note = null, key = crypto.randomUUID(), user = 'op') => request(user, `select public.bom_bulk_status_apply($1::uuid[], $2, $3, $4::uuid)`, [ids, target, note, key])
const lineOf = (p, id) => p.value.lines.find((l) => l.bom_id === id)
const statusOf = async (ids) => (await rows(`select status, count(*)::int as n from public.boms where id = any($1::uuid[]) group by status`, [ids])).map((r) => `${r.status}:${r.n}`).sort().join(',')
const stockSnap = () => val(`select md5(coalesce((select string_agg(to_jsonb(t)::text, '|' order by t.id) from public.inventory_transactions t), '')
  || coalesce((select string_agg(to_jsonb(x)::text, '|' order by x.id) from public.inventory_balances x), '')
  || coalesce((select string_agg(to_jsonb(r)::text, '|' order by r.id) from public.stock_reservations r), ''))`)
// An existing production order (before any bulk approval) on an approved BOM.
const FO = await product('FINISHED_GOOD')
const BO = (await save(FO, [item(RAW, 2)])).bom_id
await op(`select public.production_bom_activate($1, null)`, [BO])
const O1 = (await op(`select public.production_order_v2_save(null, $1::jsonb, gen_random_uuid())`, [JSON.stringify({ product_id: FO, planned_quantity: 4, production_date: today, warehouse_id: W1 })])).order_id
const orderSnap = () => val(`select md5(o.bom_id::text || o.status || coalesce((select string_agg(to_jsonb(m)::text, '|' order by m.id) from public.production_order_materials m
  where m.production_order_id = o.id), '')) from public.production_orders o where o.id = $1`, [O1])
const orderBefore = await orderSnap()

// ---- 687 valid drafts ------------------------------------------------------------------------------------------------------------------------------
console.log('\n687 draft BOMs')
await db.exec('reset role')
await db.query(`insert into public.products (company_id, sku, product_name, product_type, default_source_type, base_unit, status, standard_cost, gst_rate, hsn_code)
  select $1, 'BA-FG-' || lpad(g::text, 4, '0'), 'Bulk basin ' || g, 'FINISHED_GOOD', 'IN_HOUSE', 'PCS', 'ACTIVE', 10, 18, '6910' from generate_series(1, 687) g`, [A])
await db.query(`insert into public.boms (company_id, bom_code, finished_product_id, version, effective_from, output_quantity, output_unit, created_by)
  select $1, 'BOM-9' || lpad(row_number() over (order by p.sku)::text, 5, '0'), p.id, 1, rls_test.today(), 1, 'PCS', $2::uuid
  from public.products p where p.company_id = $1 and p.sku like 'BA-FG-%'`, [A, OP])
await db.query(`insert into public.bom_items (company_id, bom_id, line_no, component_product_id, quantity_required, unit, wastage_percentage)
  select $1, b.id, 1, $2::uuid, 3, 'KG', 0 from public.boms b where b.company_id = $1 and b.bom_code like 'BOM-9_____'`, [A, RAW])
const drafts = (await rows(`select id::text from public.boms where company_id = $1 and bom_code like 'BOM-9_____' order by bom_code`, [A])).map((r) => r.id)
ok('687 draft BOMs prepared', drafts.length === 687 && (await statusOf(drafts)) === 'DRAFT:687')
const t0 = Date.now()
const pv = await preview(drafts)
ok(`preview: 687 drafts will be approved and activated, none blocked (${Date.now() - t0} ms)`, pv.value?.summary?.approve_draft === 687 && pv.value.summary.update === 687
  && pv.value.summary.blocked === 0 && pv.value.summary.selected === 687 && (await statusOf(drafts)) === 'DRAFT:687', pv.error ?? pv.value?.summary)
const stock0 = await stockSnap()
const key687 = crypto.randomUUID()
const t1 = Date.now()
const big = await apply(drafts, 'APPROVED', 'Season launch', key687)
ok(`apply: all 687 approved and activated in one transaction (${Date.now() - t1} ms)`, !big.error && big.value.updated === 687 && (await statusOf(drafts)) === 'APPROVED:687', big.error ?? big.value?.summary)
const meta = await rows(`select count(*) filter (where approved_by = $2::uuid and approved_at is not null and submitted_by = $2::uuid and submitted_at is not null)::int as ok
  from public.boms where id = any($1::uuid[])`, [drafts, OP])
ok('approval metadata recorded by the existing approval: submitted_by / submitted_at / approved_by / approved_at', meta[0].ok === 687)
const auditCount = async (action) => val(`select count(*)::int from public.audit_logs where action = $1 and resource_id = any($2::text[])`, [action, drafts])
ok('audit per BOM: production.bom_submitted, production.bom_approved (existing) and production.bom_bulk_approved (previous / new status, batch)',
  (await auditCount('production.bom_submitted')) === 687 && (await auditCount('production.bom_approved')) === 687 && (await auditCount('production.bom_bulk_approved')) === 687
  && (await val(`select metadata ->> 'previous_status' from public.audit_logs where action = 'production.bom_bulk_approved' and resource_id = $1`, [drafts[0]])) === 'DRAFT')
ok('audit: one batch entry with the counts', (await val(`select (metadata ->> 'approved_drafts')::int from public.audit_logs where action = 'production.bom_bulk_status' and resource_id = $1`, [big.value?.batch_id])) === 687)
ok('approved BOMs are used for new production (active BOM of the product)', (await val(`select (private.production_v2_active_bom($1, b.finished_product_id)).id::text from public.boms b where b.id = $2`, [A, drafts[10]])) === drafts[10])
ok('BOM costing refreshed by the existing approval (cost snapshot written)', (await val(`select count(*)::int from public.bom_cost_snapshots where bom_id = any($1::uuid[])`, [drafts])) === 687)
ok('products.has_bom follows', (await val(`select count(*)::int from public.products p join public.boms b on b.finished_product_id = p.id where b.id = any($1::uuid[]) and p.has_bom`, [drafts])) === 687)
ok('no stock movement, balance or reservation changed', stock0 === await stockSnap())
const again = await apply(drafts, 'APPROVED', 'Season launch', key687)
ok('idempotent: the same request again returns the first result; no second approval or audit', again.value?.batch_id === big.value?.batch_id && (await auditCount('production.bom_approved')) === 687)
const skip = await preview(drafts.slice(0, 5))
ok('approved BOMs are skipped as already active', skip.value.summary.skip === 5 && lineOf(skip, drafts[0]).reason === 'Already active.')

// ---- Pending, mixed, invalid, blocked ----------------------------------------------------------------------------------------------------------
console.log('\nPending, mixed, invalid')
const FP = await product('FINISHED_GOOD')
const PEND = (await save(FP, [item(RAW, 1)])).bom_id
await op(`select public.production_bom_action($1, 'SUBMIT', null)`, [PEND])
const FI = await product('FINISHED_GOOD')
const INACT = (await save(FI, [item(RAW, 1)])).bom_id
await op(`select public.production_bom_activate($1, null)`, [INACT])
await apply([INACT], 'INACTIVE')
const FD = await product('FINISHED_GOOD')
const DRAFT1 = (await save(FD, [item(RAW, 1)])).bom_id
const FR = await product('FINISHED_GOOD')
const REJ = (await save(FR, [item(RAW, 1)])).bom_id
await op(`select public.production_bom_action($1, 'SUBMIT', null)`, [REJ])
await op(`select public.production_bom_action($1, 'REJECT', 'Wrong glaze')`, [REJ])
const FA = await product('FINISHED_GOOD')
const ARCH = (await save(FA, [item(RAW, 1)])).bom_id
await op(`select public.production_bom_action($1, 'ARCHIVE', 'Old')`, [ARCH])
const mixedIds = [PEND, INACT, DRAFT1, drafts[0]]
const mp = await preview(mixedIds)
ok('mixed selection: 1 draft, 1 pending, 1 inactive will be activated; 1 already active skipped',
  mp.value.summary.approve_draft === 1 && mp.value.summary.approve_pending === 1 && mp.value.summary.reactivate === 1 && mp.value.summary.skip === 1 && mp.value.summary.blocked === 0, mp.value?.summary)
const blockedPv = await preview([REJ, ARCH])
ok('rejected and archived BOMs are blocked with reasons', /Rejected: review the rejection/.test(lineOf(blockedPv, REJ).reason) && /Archived BOMs cannot be activated/.test(lineOf(blockedPv, ARCH).reason))
// Invalid: a draft whose component is inactive.
const FX = await product('FINISHED_GOOD')
const BADC = await product('COMPONENT')
const INVALID = (await save(FX, [item(BADC, 1)])).bom_id
await db.exec('reset role')
await db.query(`update public.products set status = 'INACTIVE' where id = $1`, [BADC])
const ip = await preview([INVALID])
ok('invalid draft (inactive component) blocked with the validation message', lineOf(ip, INVALID).action === 'BLOCKED' && /component .* is inactive/i.test(lineOf(ip, INVALID).reason), ip.value?.lines)
const before = await statusOf(mixedIds)
const atomic = await apply([...mixedIds, INVALID, REJ])
ok('atomic: with an invalid / rejected BOM in the selection nothing is changed, and each blocked BOM is named',
  /Nothing was changed: 2 of the selected BOMs cannot be activated/.test(atomic.error ?? '') && /component .* is inactive/i.test(atomic.error) && /Rejected/.test(atomic.error)
  && (await statusOf(mixedIds)) === before, atomic)
const mixedOk = await apply(mixedIds, 'APPROVED', null)
ok('after deselecting the blocked ones, the rest is approved / reactivated', !mixedOk.error && mixedOk.value.updated === 3 && mixedOk.value.skipped === 1
  && (await statusOf([PEND, INACT, DRAFT1])) === 'APPROVED:3', mixedOk.error ?? mixedOk.value)
ok('pending BOM: approved_by recorded; submitted metadata kept', (await val(`select approved_by::text from public.boms where id = $1`, [PEND])) === OP)

// Version rules.
console.log('\nVersions')
const FV = await product('FINISHED_GOOD')
const V1 = (await save(FV, [item(RAW, 1)])).bom_id
const V2 = (await save(FV, [item(RAW, 2)])).bom_id
const both = await preview([V1, V2])
ok('two versions of one product in the same call: blocked (one version at a time)', both.value.summary.blocked === 2 && both.value.lines.every((l) => /also selected/.test(l.reason)), both.value?.lines)
await op(`select public.production_bom_activate($1, null)`, [V2])
const conflict = await preview([V1])
ok('conflicting active version: an older draft overlapping a newer active version is blocked', /Newer version 2 of this product is active/.test(lineOf(conflict, V1).reason ?? ''), conflict.value?.lines)
const V3 = (await op(`select public.production_new_bom_version($1, gen_random_uuid())`, [V2])).bom_id
const repl = await preview([V3])
ok('a newer draft replacing the active version: allowed, and the preview says which version it replaces', lineOf(repl, V3).action === 'UPDATE'
  && /Replaces the active v2/.test(lineOf(repl, V3).note ?? ''), repl.value?.lines)
await apply([V3])
ok('…after approval the previous version is superseded by the existing rule; only one version is active', (await val(`select count(*)::int from public.boms where finished_product_id = $1 and status = 'APPROVED'
  and effective_from <= rls_test.today() and (effective_to is null or effective_to >= rls_test.today())`, [FV])) === 1
  && (await val(`select status from public.boms where id = $1`, [V3])) === 'APPROVED')

// Segregation of duties (company policy): approving one's own draft is refused when it is on.
await db.exec('reset role')
const policyBefore = await val(`select private.inventory_policy($1)::text`, [A])
const FS = await product('FINISHED_GOOD')
const SOD = (await save(FS, [item(RAW, 1)])).bom_id
// The company setting inventory.segregation_of_duties (private.inventory_policy; off by default in single-operator mode).
const setSod = async (on) => {
  await db.exec('reset role')
  await db.query(`delete from public.company_settings where company_id = $1 and setting_key = 'inventory.segregation_of_duties'`, [A])
  await db.query(`insert into public.company_settings (company_id, setting_key, setting_value) values ($1, 'inventory.segregation_of_duties', to_jsonb($2::boolean))`, [A, on])
}
let sodOk = true
try { await setSod(true) } catch { sodOk = false }
if (sodOk && (await val(`select (private.inventory_policy($1) ->> 'segregation_of_duties')::boolean`, [A])) === true) {
  const sp = await preview([SOD])
  ok('segregation of duties (policy on): your own draft is blocked with the existing message', /Segregation of duties/.test(lineOf(sp, SOD).reason ?? ''), sp.value?.lines)
  const sa = await apply([SOD])
  ok('…and the apply refuses it', /Segregation of duties/.test(sa.error ?? ''), sa)
  await setSod(false)
} else {
  console.log(`  (segregation-of-duties policy could not be switched in this database; policy: ${policyBefore})`)
}

// ---- Permissions and isolation ----------------------------------------------------------------------------------------------------------------
console.log('\nPermissions')
const roleWith = async (has, hasNot) => val(`select r.code from public.roles r
  where (select count(*) from public.role_permissions rp join public.permissions p on p.id = rp.permission_id where rp.role_id = r.id and p.code = any($1::text[])) = cardinality($1::text[])
    and not exists (select 1 from public.role_permissions rp join public.permissions p on p.id = rp.permission_id where rp.role_id = r.id and p.code = any($2::text[]))
  order by r.code limit 1`, [has, hasNot])
let uid = 0
const addUser = async (key, role) => {
  const id = `e7e5c800-0000-4000-8000-0000000000e${++uid}`
  await db.exec(`reset role;
    insert into rls_test.ids (key, id) values ('${key}', '${id}');
    insert into auth.users (id, email) values ('${id}', '${key}@e7.example.invalid');
    update public.profiles set company_id = rls_test.id('company_a'), is_active = true, full_name = '${key}' where id = '${id}';
    insert into public.user_roles (user_id, company_id, role_id) values ('${id}', rls_test.id('company_a'), (select id from public.roles where code = '${role}'))`)
}
const FU = await product('FINISHED_GOOD')
const UNAUTH = (await save(FU, [item(RAW, 1)])).bom_id
const NOAPPROVE = await roleWith(['production_bom.update'], ['production_bom.approve'])
if (NOAPPROVE) {
  await addUser('ba_upd', NOAPPROVE)
  const r1 = await apply([UNAUTH], 'APPROVED', null, crypto.randomUUID(), 'ba_upd')
  const r2 = await preview([UNAUTH], 'APPROVED', 'ba_upd')
  ok(`unauthorised: a ${NOAPPROVE} user (no production_bom.approve) can neither approve nor preview approval`, /production_bom\.approve|not allowed/i.test(r1.error ?? '') && Boolean(r2.error)
    && (await val(`select status from public.boms where id = $1`, [UNAUTH])) === 'DRAFT', { r1, r2 })
}
const APPROVER_ONLY = await roleWith(['production_bom.approve'], ['production_bom.update'])
if (APPROVER_ONLY) {
  await addUser('ba_appr', APPROVER_ONLY)
  const r3 = await preview([UNAUTH], 'APPROVED', 'ba_appr')
  ok(`a ${APPROVER_ONLY} user without production_bom.update cannot submit someone else's draft (blocked with the reason)`, /You may not submit this draft/.test(lineOf(r3, UNAUTH)?.reason ?? ''), r3)
}
const anon = await apply([UNAUTH], 'APPROVED', null, crypto.randomUUID(), null)
ok('anonymous callers are refused', Boolean(anon.error), anon)
const FB = await product('FINISHED_GOOD', 'PCS', 'b_op', B)
const RB = await product('RAW_MATERIAL', 'KG', 'b_op', B)
const BOM_B = (await save(FB, [item(RB, 1)], 'b_op')).bom_id
const cross = await apply([BOM_B], 'APPROVED')
ok('cross-company: company A cannot approve company B\'s draft (not found; nothing changed)', /BOM not found in your company/.test(cross.error ?? '')
  && (await val(`select status from public.boms where id = $1`, [BOM_B])) === 'DRAFT', cross)
const crossB = await apply([UNAUTH], 'APPROVED', null, crypto.randomUUID(), 'b_op')
ok('…and company B cannot approve company A\'s draft', /BOM not found in your company/.test(crossB.error ?? '') && (await val(`select status from public.boms where id = $1`, [UNAUTH])) === 'DRAFT', crossB)

// ---- Production, inventory, Return to Inventory, deactivation ----------------------------------------------------------------------------
console.log('\nProduction and inventory')
ok('the existing production order keeps its BOM and material snapshot', orderBefore === await orderSnap())
const FT = await product('FINISHED_GOOD')
const MOULD = await product('COMPONENT')
const RT = (await save(FT, [item(RAW, 1, { return_to_stock: false }), item(MOULD, 2, { return_to_stock: true })])).bom_id
const rt = await apply([RT])
ok('Return to Inventory: the flag survives bulk approval', !rt.error && (await val(`select return_to_stock from public.bom_items where bom_id = $1 and component_product_id = $2`, [RT, MOULD])) === true, rt)
const OT = (await op(`select public.production_order_v2_save(null, $1::jsonb, gen_random_uuid())`, [JSON.stringify({ product_id: FT, planned_quantity: 3, production_date: today, warehouse_id: W1 })])).order_id
const done = await request('op', `select public.production_order_v2_complete($1, $2::jsonb, gen_random_uuid())`, [OT, JSON.stringify({ actual_quantity: 3, production_date: today })])
ok('…and production with the bulk-approved BOM credits the returned component (2 × 3 = 6)', !done.error
  && Number(await val(`select sum(quantity)::numeric from public.production_component_returns where production_order_id = $1`, [OT])) === 6, done.error)
const deact = await apply(drafts.slice(0, 3), 'INACTIVE')
ok('deactivation unchanged: approved → inactive', !deact.error && deact.value.updated === 3 && (await statusOf(drafts.slice(0, 3))) === 'INACTIVE:3', deact)
const react = await apply(drafts.slice(0, 3))
ok('reactivation unchanged: inactive → approved', !react.error && react.value.summary.reactivate === 3 && (await statusOf(drafts.slice(0, 3))) === 'APPROVED:3', react)

// ---- Rollback ------------------------------------------------------------------------------------------------------------------------------------
await db.close()
const db2 = new PGlite()
await db2.exec(await read(path.join(root, 'supabase', 'tests', 'local_supabase_shim.sql')))
for (const f of files.filter((x) => x < `${NAME}.sql`)) await db2.exec(await read(path.join(migDir, f)))
const srcs = async () => (await db2.query(`select string_agg(proname || ':' || md5(prosrc), ',' order by proname) as s from pg_proc
  where proname in ('bom_bulk_status_lines', 'bom_bulk_status_summary', 'bom_bulk_status_preview', 'bom_bulk_status_apply')`)).rows[0].s
const original = await srcs()
await db2.exec(migration)
const changed = await srcs()
await db2.exec(await read(path.join(root, 'supabase', 'rollback', `${NAME}_down.sql`)))
ok('rollback restores the 20261231091200 functions exactly', original !== changed && (await srcs()) === original)
await db2.exec(migration)
ok('re-apply after rollback', (await srcs()) === changed)
await db2.close()

console.log(`\n${failed === 0 ? '✓' : '✗'} BOM bulk approve check: ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
