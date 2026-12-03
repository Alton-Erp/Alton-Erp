// Sales order fulfilment dashboard (migration 20261231091800): the read-only data function for one or several orders,
// checked against the existing helpers, with the dashboard planner run on its output: reconciliation of every line,
// shared stock and components used once across merged orders, multi-level BOMs, two warehouses, linked / unlinked
// production, open purchase orders, partial dispatch, invoices, cancellations, module permissions (restricted sections),
// company isolation, nothing written, rollback.
//
//   npm run test:db:so-fulfilment
//
// Local PGlite database only (throwaway, in memory).

import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { PGlite } from '@electric-sql/pglite'

import { kpis, planFulfilment, reconciles, groupByProduct } from '../../src/features/sales/fulfilment/fulfilment-model.ts'
import { SECTIONS, buildTables, toCsvFiles, toXlsxSheets } from '../../src/features/sales/fulfilment/fulfilment-export.ts'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const read = (p) => readFile(p, 'utf8')
const migDir = path.join(root, 'supabase', 'migrations')
const NAME = '20261231091800_so_fulfilment_dashboard'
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
  console.log(`  ${cond ? '✓' : '✗'} ${name}${cond ? '' : ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)?.slice(0, 1200)}`}`)
}
const val = async (sql, params) => { await db.exec('reset role'); return Object.values((await db.query(sql, params)).rows[0] ?? {})[0] }
const rows = async (sql, params) => { await db.exec('reset role'); return (await db.query(sql, params)).rows }
async function request(user, sql, params) {
  await db.exec('reset role')
  await db.exec('begin')
  try {
    if (user) {
      await db.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: (await db.query(`select rls_test.id($1)::text as i`, [user])).rows[0].i, role: 'authenticated' })])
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
const as = async (user, sql, params) => { const r = await request(user, sql, params); if (r.error) throw new Error(`${sql.slice(0, 100)}… → ${r.error}`); return r.value }
const A = await val(`select rls_test.id('company_a')::text`)
const W1 = await val(`select rls_test.id('w1')::text`)
const CUS = await val(`select rls_test.get('cus') ->> 'customer_id'`)
const SUP = await val(`select rls_test.get('sup') ->> 'supplier_id'`)
const today = await val(`select ((now() at time zone 'Asia/Kolkata')::date)::text`)
const addDays = (d, n) => { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10) }

// ---- Fixtures (before the migration: the function only reads existing data) ------------------------------------------------
await db.exec(`reset role; insert into public.warehouses (company_id, warehouse_code, warehouse_name, is_default) values ('${A}', 'W2', 'Second store', false)`)
const W2 = await val(`select id::text from public.warehouses where company_id = $1 and warehouse_code = 'W2'`, [A])
let n = 0
const ean13 = (twelve) => twelve + ((10 - (twelve.split('').reduce((t, d, i) => t + Number(d) * (i % 2 ? 3 : 1), 0) % 10)) % 10)
const product = (type, unit, source = 'IN_HOUSE', price = 100) => as('op', `insert into public.products (company_id, sku, product_name, product_type, default_source_type, base_unit, status,
  standard_cost, selling_price, gst_rate, hsn_code, ean) values ($1, $2, $3, $4, $5, $6, 'ACTIVE', 10, $7, 18, '6910', $8) returning id`,
  [A, `FD-${++n}`, `Fulfilment ${type} ${n}`, type, source, unit, price, ean13(`00890123450${String(n).padStart(1, '0').slice(-1)}`)])
const stock = async (p, qty, wh = W1) => {
  await db.exec('reset role')
  await db.query(`select private.post_movement($1, 'OPENING_STOCK', private.ensure_batch($1, $2, 'IN_HOUSE', null, null, null, 10, 'OPENING', null, $3, private.production_v2_default_location($3), false),
    private.production_v2_default_location($3), $4, 10, 'OPENING', 'OPEN-FD', null, 'Opening stock', null, now(), 'OPENING', null)`, [A, p, wh, qty])
}
const bom = async (fg, items) => {
  const b = await as('op', `select public.production_save_bom(null, $1, rls_test.today(), null, 1, null, $2::jsonb, gen_random_uuid())`,
    [fg, JSON.stringify(items.map(([c, q]) => ({ component_product_id: c, quantity_required: q, unit: null, wastage_percentage: 0 })))])
  await as('op', `select public.production_bom_activate($1, null)`, [b.bom_id])
  return b.bom_id
}
const RAW1 = await product('RAW_MATERIAL', 'KG', 'OUTSOURCED')
const RAW2 = await product('RAW_MATERIAL', 'PCS', 'OUTSOURCED')
const SUB1 = await product('SUBASSEMBLY', 'PCS')
const FG1 = await product('FINISHED_GOOD', 'PCS', 'IN_HOUSE', 1000)
const FG2 = await product('FINISHED_GOOD', 'PCS', 'IN_HOUSE', 500)
const FG3 = await product('FINISHED_GOOD', 'PCS', 'OUTSOURCED', 300)
await bom(SUB1, [[RAW1, 1.5]])
await bom(FG1, [[SUB1, 1], [RAW2, 2]])
await bom(FG2, [[RAW2, 3]])
await stock(FG1, 10)
await stock(FG2, 2, W2)
await stock(RAW1, 9)
await stock(RAW2, 20)
await stock(SUB1, 1)
const saveSo = async (lines, header = {}) => (await as('op', `select public.sales_order_v2_save(null, $1::jsonb, $2::jsonb, gen_random_uuid())`,
  [JSON.stringify({ customer_id: CUS, ...header }), JSON.stringify(lines.map(([p, q]) => ({ product_id: p, quantity: q })))])).sales_order_id
// Order 1 (expires first): 30 FG1 (10 reserved from stock, materials reserved for the rest), 4 FG2, 6 FG3 (bought in).
const SO1 = await saveSo([[FG1, 30], [FG2, 4], [FG3, 6]], { expiry_date: addDays(today, 5) })
// Order 2 (later expiry): competes for the same free FG2 stock and the shared RAW2.
const SO2 = await saveSo([[FG1, 5], [FG2, 6]], { expiry_date: addDays(today, 20) })
const line = (so, p) => val(`select id::text from public.sales_order_lines where sales_order_id = $1 and product_id = $2`, [so, p])
const L1 = await line(SO1, FG1)
// Stock received after the orders were saved: free (not reserved) finished goods and components the orders compete for.
await stock(FG2, 3)
await stock(RAW2, 10)
// Partial dispatch of 4 FG1, a linked production order for 8 FG1, an unlinked open production order for 3 FG2.
await as('op', `select public.sales_order_v2_dispatch($1, $2::jsonb, '{}'::jsonb, gen_random_uuid())`, [SO1, JSON.stringify([{ line_id: L1, quantity: 4 }])])
await db.exec('reset role')
await db.query(`insert into public.production_orders (company_id, production_order_number, finished_product_id, bom_id, bom_code, bom_version, unit, planned_quantity, status,
    source_warehouse_id, destination_warehouse_id, sales_order_id, sales_order_line_id, target_completion_date, created_by, planned_start_date)
  select $1, 'PRD-FD-1', $2, b.id, b.bom_code, b.version, 'PCS', 8, 'APPROVED', $3, $3, $4, $5, $6::date, rls_test.id('op'), rls_test.today() from public.boms b where b.finished_product_id = $2 and b.status = 'APPROVED'`,
[A, FG1, W1, SO1, L1, addDays(today, 3)])
await db.query(`insert into public.production_orders (company_id, production_order_number, finished_product_id, bom_id, bom_code, bom_version, unit, planned_quantity, status,
    source_warehouse_id, destination_warehouse_id, target_completion_date, created_by, planned_start_date)
  select $1, 'PRD-FD-2', $2, b.id, b.bom_code, b.version, 'PCS', 3, 'IN_PROGRESS', $3, $3, $4::date, rls_test.id('op'), rls_test.today() - 3 from public.boms b where b.finished_product_id = $2 and b.status = 'APPROVED'`,
[A, FG2, W1, addDays(today, -1)])
// Open purchase order for the bought-in FG3.
const PO = await as('op', `select public.purchase_order_save(null, $1::jsonb, $2::jsonb, null, gen_random_uuid())`,
  [JSON.stringify({ supplier_id: SUP, purchase_type: 'FINISHED_GOODS', warehouse_id: W1, expected_delivery_date: addDays(today, 6) }), JSON.stringify([{ product_id: FG3, quantity: 4, unit_price: 200 }])])
  .catch(async () => as('op', `select public.purchase_order_save(null, $1::jsonb, $2::jsonb, null, gen_random_uuid())`,
    [JSON.stringify({ supplier_id: SUP, purchase_type: 'RAW_MATERIAL', warehouse_id: W1, expected_delivery_date: addDays(today, 6) }), JSON.stringify([{ product_id: FG3, quantity: 4, unit_price: 200 }])]))
await as('op', `select public.purchase_order_open($1)`, [PO.po_id])
// Invoice for the 4 dispatched FG1.
const inv = await as('op', `select public.sales_invoice_v2_save(null, $1::jsonb, $2::jsonb, null, gen_random_uuid())`,
  [JSON.stringify({ sales_order_id: SO1 }), JSON.stringify([{ product_id: FG1, sales_order_line_id: L1, quantity: 4 }])])
await as('op', `select public.sales_invoice_v2_issue($1, false, gen_random_uuid())`, [inv.invoice_id])
// A cancelled order (manual) and an order with a cancelled line.
const SO3 = await saveSo([[FG2, 1]])
await as('op', `select public.sales_order_v2_cancel($1, 'Customer withdrew', gen_random_uuid())`, [SO3])

const migration = await read(path.join(migDir, `${NAME}.sql`))
await db.exec(migration)
await db.exec(migration)
console.log(`✓ ${NAME} applied (twice)`)

// ---- The data function --------------------------------------------------------------------------------------------------------------
console.log('\nData function')
const snapshot = () => val(`select md5(coalesce((select string_agg(to_jsonb(t)::text, '|' order by t.id) from public.inventory_transactions t), '')
  || coalesce((select string_agg(to_jsonb(x)::text, '|' order by x.id) from public.inventory_balances x), '')
  || coalesce((select string_agg(to_jsonb(r)::text, '|' order by r.id) from public.stock_reservations r), '')
  || coalesce((select string_agg(to_jsonb(o)::text, '|' order by o.id) from public.production_orders o), '')
  || coalesce((select string_agg(to_jsonb(s)::text, '|' order by s.id) from public.sales_orders s), '')
  || coalesce((select string_agg(to_jsonb(l)::text, '|' order by l.id) from public.sales_order_lines l), '')
  || (select count(*)::text from public.audit_logs))`)
const before = await snapshot()
const t0 = Date.now()
const one = await as('op', `select public.sales_order_fulfilment_data($1::uuid[])`, [[SO1]])
ok(`one order: header, lines, products (incl. BOM components at every level) in ${Date.now() - t0} ms`, one.orders.length === 1 && one.lines.length === 3
  && [RAW1, RAW2, SUB1, FG1, FG2, FG3].every((p) => one.products.some((x) => x.id === p)), one.products?.map((p) => p.sku))
ok('nothing is written by reading (stock, reservations, production, orders, audit unchanged)', before === await snapshot())
const h = one.orders[0]
ok('header: customer, expiry date, warehouse, owner, last update, totals', h.customer_name && h.expiry_date === addDays(today, 5) && h.owner_name !== undefined && h.updated_at && Number(h.taxable_total) > 0)
const l1 = one.lines.find((l) => l.id === L1)
ok('line figures match the existing helpers: dispatched 4, reserved (open reservation), posted invoiced 4', Number(l1.dispatched) === 4
  && Number(l1.reserved) === Number(await val(`select private.so_line_open_reserved($1)`, [L1])) && Number(l1.invoiced_posted) === 4, l1)
ok('material reserved for the line is returned per component', Array.isArray(l1.material_reserved))
ok('active BOMs of every level (FG1, FG2, SUB1)', one.boms.length >= 3 && one.boms.some((b) => b.product_id === SUB1) && one.boms.find((b) => b.product_id === FG1).items.length === 2)
ok('storage stock per product and warehouse (FG2 in W2)', one.stock.some((s) => s.product_id === FG2 && s.warehouse_id === W2 && Number(s.on_hand) === 2))
ok('linked production (PRD-FD-1) and unlinked open production for the products (PRD-FD-2)', one.production.some((o) => o.production_order_number === 'PRD-FD-1' && o.sales_order_line_id === L1)
  && one.production.some((o) => o.production_order_number === 'PRD-FD-2' && o.sales_order_line_id === null))
ok('open purchase order for FG3 (pending 4)', one.incoming.some((i) => i.product_id === FG3 && Number(i.pending) === 4 && i.expected_delivery_date === addDays(today, 6)))
ok('invoice listed with the line quantity', one.invoices.some((i) => i.status === 'ISSUED' && i.lines.some((x) => x.line_id === L1 && Number(x.quantity) === 4)))
ok('dispatch (consignment) listed with its lines', one.fulfilments.some((f) => f.lines.some((x) => x.line_id === L1 && Number(x.dispatched) === 4)))
const dup = await request('op', `select public.sales_order_fulfilment_data($1::uuid[])`, [[SO1, SO1, null]])
ok('duplicate and empty ids are ignored', !dup.error && dup.value.orders.length === 1)
ok('no orders: refused', /at least one/i.test((await request('op', `select public.sales_order_fulfilment_data('{}'::uuid[])`)).error ?? ''))
ok('over 100 orders: refused', /at most 100/i.test((await request('op', `select public.sales_order_fulfilment_data(array(select gen_random_uuid() from generate_series(1, 101)))`)).error ?? ''))

// ---- Planner on the server data ----------------------------------------------------------------------------------------------------
console.log('\nReconciliation and planning (one order)')
const plan1 = planFulfilment(one, { priority: 'EXPIRY' })
ok('every line reconciles: ordered = fulfilled + cancelled + reserved + linked production + free stock + unlinked production + manufacturable + shortage',
  plan1.lines.every(reconciles), plan1.lines.map((l) => [l.line.sku, l.ordered, l.fulfilled, l.reserved, l.allocated_production, l.unreserved_stock, l.unallocated_production, l.manufacturable, l.shortage, l.not_assessed]))
const p1 = plan1.lines.find((l) => l.line.id === L1)
ok('FG1: 4 fulfilled, reserved finished goods confirmed, 8 in linked production (confirmed)', p1.fulfilled === 4 && p1.reserved === Number(l1.reserved) && p1.allocated_production === 8, p1)
ok('FG1: the rest is manufacturable from components (multi-level: SUB1 from stock, then made from RAW1) or short, never both', p1.manufacturable + p1.shortage === p1.outstanding - p1.reserved - p1.allocated_production - p1.unreserved_stock - p1.unallocated_production, p1)
const p3 = plan1.lines.find((l) => l.line.product_id === FG3)
ok('FG3 (bought in, no BOM): short 6, open PO 4 shown separately (not as stock); classified "purchase required"', p3.shortage === 6 && p3.incoming === 4 && p3.shortage_class === 'PURCHASE_REQUIRED', p3)
const k1 = kpis(plan1)
ok('KPIs per unit, fulfilment % = dispatched / (ordered - cancelled)', k1.ordered.PCS === 40 && k1.fulfilled.PCS === 4 && k1.fulfilment_pct === 10, k1)
ok('values: fulfilled + outstanding = net (excl. GST) per line; invoiced value from the posted invoice', plan1.lines.every((l) => Math.abs(l.values.fulfilled + l.values.outstanding - l.values.net) < 0.01)
  && p1.values.invoiced === p1.values.fulfilled, p1.values)

console.log('\nMerged orders (shared stock and components)')
const both = await as('op', `select public.sales_order_fulfilment_data($1::uuid[])`, [[SO1, SO2, SO3]])
const planE = planFulfilment(both, { priority: 'EXPIRY' })
ok('all lines reconcile across the merged orders (incl. the cancelled order)', planE.lines.every(reconciles))
const freeFG2 = both.stock.filter((s) => s.product_id === FG2).reduce((s, x) => s + Number(x.available), 0)
const usedFG2 = planE.lines.filter((l) => l.line.product_id === FG2).reduce((s, l) => s + l.unreserved_stock, 0)
const fg2 = (so) => planE.lines.find((l) => l.order.id === so && l.line.product_id === FG2)
ok(`free FG2 stock (${freeFG2}) is given once: order 1 (earlier expiry) gets its 2, order 2 the remaining 1`, freeFG2 === 3 && usedFG2 === 3
  && fg2(SO1).unreserved_stock === 2 && fg2(SO2).unreserved_stock === 1, planE.lines.filter((l) => l.line.product_id === FG2).map((l) => [l.order.sales_order_number, l.reserved, l.unreserved_stock, l.unallocated_production]))
ok('the unlinked open production (3 FG2) is shared the same way: order 2 next', fg2(SO2).unallocated_production === 3 && fg2(SO1).unallocated_production === 0)
const planR = planFulfilment(both, { priority: 'MANUAL', manualOrder: [SO2, SO1] })
const fg2r = (so) => planR.lines.find((l) => l.order.id === so && l.line.product_id === FG2)
ok('with order 2 first, it takes the free stock instead', fg2r(SO2).unreserved_stock === 3 && fg2r(SO1).unreserved_stock === 0)
const freeRAW2 = both.stock.filter((s) => s.product_id === RAW2).reduce((s, x) => s + Number(x.available), 0)
const manuf = planE.lines.reduce((s, l) => s + (l.line.product_id === FG2 ? l.manufacturable * 3 : l.line.product_id === FG1 ? l.manufacturable * 2 : 0), 0)
const matReserved = both.lines.reduce((s, l) => s + (l.material_reserved ?? []).filter((m) => m.product_id === RAW2).reduce((a, m) => a + Number(m.quantity), 0), 0)
ok(`shared RAW2: components for everything marked manufacturable (${manuf}) fit in free + line-reserved stock (${freeRAW2} + ${matReserved})`, manuf <= freeRAW2 + matReserved + 1e-9)
const seq = planE.lines.map((l) => l.order.id)
ok('earliest expiry first: order 1 lines are planned before order 2, the order without expiry last', seq.indexOf(SO1) < seq.indexOf(SO2) && seq.lastIndexOf(SO2) < seq.lastIndexOf(SO3))
const planM = planFulfilment(both, { priority: 'MANUAL', manualOrder: [SO2, SO1] })
ok('manual priority puts order 2 first', planM.lines[0].order.id === SO2 && planM.lines.every(reconciles))
const g = groupByProduct(planE).find((x) => x.product_id === FG2)
ok('consolidated product view combines FG2 across orders and keeps the order-level lines', g && g.lines.length === 3 && g.ordered === 11)
ok('consolidated BOM: each component netted once (RAW1, RAW2, SUB1 listed once)', planE.components && ['FD-1', 'FD-2'].every((s) => planE.components.filter((c) => c.sku === s).length <= 1), planE.components)
const p3c = planE.lines.find((l) => l.order.id === SO3)
ok('cancelled order: everything cancelled, nothing outstanding or planned', p3c.status === 'CANCELLED' && p3c.cancelled === 1 && p3c.outstanding === 0)

console.log('\nExports from the server data')
const ctx = { data: both, plan: planE, generatedAt: new Date() }
const tables = buildTables(ctx, SECTIONS.map((s) => s.id), planE.lines)
ok(`all ${SECTIONS.length} sections build`, tables.length === SECTIONS.length && tables.every((t) => t.columns.length > 0))
const sheets = toXlsxSheets(ctx, tables, planE.lines)
ok('Excel: frozen header row and auto-filter on every sheet', sheets.every((s) => s.freezeRows > 0 && s.autoFilter))
const csv = toCsvFiles(ctx, tables, planE.lines)
ok('CSV: EAN codes kept as text with leading zeros', csv.find((f) => f.name.startsWith('Ordered')).data.includes('0089012345'))

// ---- Permissions and isolation ------------------------------------------------------------------------------------------------------
console.log('\nPermissions and isolation')
const roleWith = async (has, hasNot) => val(`select r.code from public.roles r
  where (select count(*) from public.role_permissions rp join public.permissions p on p.id = rp.permission_id where rp.role_id = r.id and p.code = any($1::text[])) = cardinality($1::text[])
    and not exists (select 1 from public.role_permissions rp join public.permissions p on p.id = rp.permission_id where rp.role_id = r.id and p.code = any($2::text[]))
  order by r.code limit 1`, [has, hasNot])
let uid = 0
const addUser = async (key, role) => {
  const id = `e7e5c800-0000-4000-8000-0000000001a${++uid}`
  await db.exec(`reset role;
    insert into rls_test.ids (key, id) values ('${key}', '${id}');
    insert into auth.users (id, email) values ('${id}', '${key}@e7.example.invalid');
    update public.profiles set company_id = rls_test.id('company_a'), is_active = true, full_name = '${key}' where id = '${id}';
    insert into public.user_roles (user_id, company_id, role_id) values ('${id}', rls_test.id('company_a'), (select id from public.roles where code = '${role}'))`)
}
await db.exec(`reset role;
  insert into public.roles (code, name, description, is_system) values ('FD_SALES_VIEW', 'Sales viewer (test)', 'sales_orders.read only', false);
  insert into public.role_permissions (role_id, permission_id) select r.id, p.id from public.roles r, public.permissions p where r.code = 'FD_SALES_VIEW' and p.code = 'sales_orders.read';`)
const limited = await roleWith(['sales_orders.read'], ['inventory.read', 'manufacturing.read', 'purchases.read', 'purchase_order.read'])
if (limited) {
  await addUser('fd_sales', limited)
  const r = await request('fd_sales', `select public.sales_order_fulfilment_data($1::uuid[])`, [[SO1]])
  ok(`a ${limited} user (sales only) sees the order, but stock, production and purchase sections are restricted (null, not zero)`, !r.error && r.value.lines.length === 3
    && r.value.stock === null && r.value.production === null && r.value.incoming === null && r.value.access.inventory === false, r.error ?? r.value?.access)
  const pr = planFulfilment(r.value)
  ok('…and the dashboard marks those estimates "not assessed" instead of shortage; lines still reconcile', pr.lines.every(reconciles) && pr.restricted.includes('stock')
    && pr.lines.every((l) => l.unreserved_stock === 0 && l.manufacturable === 0) && pr.lines.some((l) => l.not_assessed > 0), pr.lines.map((l) => [l.line.sku, l.shortage, l.not_assessed]))
} else ok('a sales-only role exists for the restricted check', false, 'no such role')
const noSales = await roleWith(['inventory.read'], ['sales_orders.read'])
if (noSales) {
  await addUser('fd_inv', noSales)
  ok(`a ${noSales} user without sales_orders.read is refused`, Boolean((await request('fd_inv', `select public.sales_order_fulfilment_data($1::uuid[])`, [[SO1]])).error))
}
ok('anonymous callers are refused', Boolean((await request(null, `select public.sales_order_fulfilment_data($1::uuid[])`, [[SO1]])).error))
ok('company B cannot read company A\'s order (not found)', /not found in your company/i.test((await request('b_op', `select public.sales_order_fulfilment_data($1::uuid[])`, [[SO1]])).error ?? ''))
const SOB = await (async () => {
  await db.exec('reset role')
  const cb = (await db.query(`insert into public.customers (company_id, customer_code, customer_name, status) values (rls_test.id('company_b'), 'FD-B', 'B buyer', 'ACTIVE') returning id`)).rows[0].id
  const pb = (await db.query(`insert into public.products (company_id, sku, product_name, product_type, default_source_type, base_unit, status, selling_price, gst_rate, hsn_code)
    values (rls_test.id('company_b'), 'FD-B1', 'B basin', 'FINISHED_GOOD', 'IN_HOUSE', 'PCS', 'ACTIVE', 50, 18, '6910') returning id`)).rows[0].id
  return (await as('b_op', `select public.sales_order_v2_save(null, $1::jsonb, $2::jsonb, gen_random_uuid())`, [JSON.stringify({ customer_id: cb }), JSON.stringify([{ product_id: pb, quantity: 2 }])])).sales_order_id
})()
ok('merging an order of another company is refused as a whole (nothing leaks)', /not found in your company/i.test((await request('op', `select public.sales_order_fulfilment_data($1::uuid[])`, [[SO1, SOB]])).error ?? ''))
ok('the function is not callable by anon (grant)', (await val(`select has_function_privilege('anon', 'public.sales_order_fulfilment_data(uuid[])', 'EXECUTE')`)) === false)
ok('STABLE (runs in read-only transactions)', (await val(`select provolatile from pg_proc where proname = 'sales_order_fulfilment_data'`)) === 's')

// ---- Financial reconciliation on real cancellations ----------------------------------------------------------------------------------
console.log('\nFinancial reconciliation (real cancellations)')
const identity = (v) => Math.abs(v.original - (v.fulfilled + v.cancelled + v.outstanding)) < 0.005 && Math.abs(v.net - (v.fulfilled + v.outstanding)) < 0.005
const taxBefore = Number(await val(`select taxable_value from public.sales_order_lines where id = $1`, [L1]))
await rows(`update public.sales_orders set order_date = $2::date, expiry_date = $3::date where id = $1`, [SO1, addDays(today, -9), addDays(today, -1)])
const exp = await val(`select private.so_expiry_process()`)
const after1 = await as('op', `select public.sales_order_fulfilment_data($1::uuid[])`, [[SO1]])
const fp = planFulfilment(after1)
const f1 = fp.lines.find((l) => l.line.id === L1)
ok('automatic expiry cancelled the rest of order 1; the stored line value was not re-priced', exp.cancelled >= 1 && after1.orders[0].cancellation_source === 'AUTO_EXPIRY'
  && Number(after1.lines.find((l) => l.id === L1).taxable_value) === taxBefore, { exp, taxBefore })
ok('…so values are read on the original basis: original = fulfilled + cancelled + outstanding, outstanding value 0, cancelled value not deducted twice',
  f1.values.basis === 'ORIGINAL' && identity(f1.values) && f1.values.outstanding === 0 && f1.values.fulfilled > 0 && f1.values.cancelled > 0
  && Math.abs(f1.values.original - taxBefore) < 0.005, f1.values)
ok('…every line and the order totals reconcile (per currency)', fp.lines.every((l) => identity(l.values)) && (() => {
  const k = kpis(fp); return Object.keys(k.values.original).every((c) => Math.abs(k.values.original[c] - k.values.fulfilled[c] - k.values.cancelled[c] - k.values.outstanding[c]) < 0.01)
})())
const L2fg2 = await line(SO2, FG2)
const L2fg1 = await line(SO2, FG1)
const ed = await request('op', `select public.sales_order_v2_save($1, $2::jsonb, $3::jsonb, gen_random_uuid())`, [SO2,
  JSON.stringify({ customer_id: CUS, customer_po_expiry_date: addDays(today, 15) }), JSON.stringify([{ line_id: L2fg1, product_id: FG1, quantity: 5 }])])
const after2 = await as('op', `select public.sales_order_fulfilment_data($1::uuid[])`, [[SO2]])
const rem = planFulfilment(after2).lines.find((l) => l.line.id === L2fg2)
ok('a line removed by an order edit (re-priced to 0): after-cancellation basis, the cancelled value is the line\'s historical value', !ed.error && rem.values.basis === 'AFTER_CANCELLATION'
  && rem.values.net === 0 && rem.values.cancelled === rem.values.original && rem.values.original > 0 && identity(rem.values), ed.error ?? rem.values)
ok('customer PO expiry date returned for the dashboard', after2.orders[0].customer_po_expiry_date === addDays(today, 15))
await saveSo([[FG1, 50]]) // another order for more than the free stock: partly unreserved
const comp = (await as('op', `select public.sales_order_fulfilment_data($1::uuid[])`, [[SO1]])).competing
ok('competing demand: unreserved quantity of open orders outside the selection, per product (order 2\'s FG1)', comp.some((c) => c.product_id === FG1 && Number(c.unreserved) > 0 && c.orders >= 1), comp)

// ---- Performance --------------------------------------------------------------------------------------------------------------------
console.log('\nPerformance')
await db.exec('reset role')
await db.query(`insert into public.products (company_id, sku, product_name, product_type, default_source_type, base_unit, status, selling_price, gst_rate, hsn_code)
  select $1, 'FD-BULK-' || lpad(g::text, 4, '0'), 'Bulk ' || g, 'FINISHED_GOOD', 'IN_HOUSE', 'PCS', 'ACTIVE', 100, 18, '6910' from generate_series(1, 500) g`, [A])
const bulk = (await rows(`select id from public.products where company_id = $1 and sku like 'FD-BULK-%' order by sku`, [A])).map((r) => r.id)
const BIG = await saveSo(bulk.map((p, i) => [p, (i % 7) + 1]))
const t1 = Date.now()
const big = await as('op', `select public.sales_order_fulfilment_data($1::uuid[])`, [[BIG, SO1, SO2]])
const fetchMs = Date.now() - t1
const t2 = Date.now()
const bigPlan = planFulfilment(big)
const planMs = Date.now() - t2
const t3 = Date.now()
const bigTables = buildTables({ data: big, plan: bigPlan, generatedAt: new Date() }, SECTIONS.map((s) => s.id), bigPlan.lines)
const bigX = toXlsxSheets({ data: big, plan: bigPlan, generatedAt: new Date() }, bigTables, bigPlan.lines)
const expMs = Date.now() - t3
ok(`a 500-line order merged with two others: data ${fetchMs} ms (PGlite), plan ${planMs} ms, export tables ${expMs} ms; all ${bigPlan.lines.length} lines reconcile`,
  big.lines.length === 505 && bigPlan.lines.every(reconciles) && bigX.length === SECTIONS.length && planMs < 5000)

// ---- Rollback -----------------------------------------------------------------------------------------------------------------------
await db.exec(await read(path.join(root, 'supabase', 'rollback', `${NAME}_down.sql`)))
ok('rollback removes the function and the index; no data touched', (await val(`select count(*)::int from pg_proc where proname = 'sales_order_fulfilment_data'`)) === 0
  && (await val(`select count(*)::int from pg_indexes where indexname = 'production_orders_sales_order_idx'`)) === 0 && (await val(`select count(*)::int from public.sales_orders where id = $1`, [SO1])) === 1)
await db.exec(migration)
ok('re-apply after rollback', (await val(`select count(*)::int from pg_proc where proname = 'sales_order_fulfilment_data'`)) === 1)
await db.close()

console.log(`\n${failed === 0 ? '✓' : '✗'} Sales order fulfilment check: ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
