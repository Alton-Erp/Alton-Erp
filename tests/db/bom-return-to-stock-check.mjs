// BOM component "Subtract / Return to Inventory" (migration 20261231091100): the flag on BOM lines; marked components are not
// reserved / issued / consumed; on recorded output their BOM quantity for the quantity produced is credited to stock (ledger type
// PRODUCTION_COMPONENT_RETURN) once per receipt; reversing the output reverses the credit with a linked entry, once; company
// isolation and permissions; templates unchanged; ERP reset; rollback.
//
//   npm run test:db:bom-return-to-stock
//
// Local PGlite database only (throwaway, in memory). One committed transaction per call, as the app does.

import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { PGlite } from '@electric-sql/pglite'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const read = (p) => readFile(p, 'utf8')
const migDir = path.join(root, 'supabase', 'migrations')
const NAME = '20261231091100_bom_component_return_to_stock'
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
    return { value: Object.values(r.rows[0] ?? {})[0], rows: r.rows }
  } catch (e) {
    try { await db.exec('rollback') } catch { /* ended */ }
    return { error: e.message }
  }
}
const as = async (user, sql, params) => { const r = await request(user, sql, params); if (r.error) throw new Error(`${sql.slice(0, 90)}… → ${r.error}`); return r.value }
const op = (sql, params) => as('op', sql, params)
const A = await val(`select rls_test.id('company_a')::text`)
const W1 = await val(`select rls_test.id('w1')::text`)
const G1 = await val(`select rls_test.id('g1')::text`)
const OP = await val(`select rls_test.id('op')::text`)
const today = await val(`select rls_test.today()::text`)

// Stage-7 data before the migration: its BOM lines and order lines must come out unmarked.
const preBoms = await val(`select count(*)::int from public.bom_items`)
const preOrderLines = await val(`select count(*)::int from public.production_order_materials`)

const migration = await read(path.join(migDir, `${NAME}.sql`))
await db.exec(migration)
await db.exec(migration)
console.log(`✓ ${NAME} applied (twice)`)

// ---- Fixtures ---------------------------------------------------------------------------------------------------------------------------------
let n = 0
const product = (type, unit, extra = {}) => op(`insert into public.products (company_id, sku, product_name, product_type, default_source_type, base_unit, status,
    standard_cost, gst_rate, hsn_code, track_batches) values ($1, $2, $3, $4, 'IN_HOUSE', $5, 'ACTIVE', 10, 18, '6910', $6) returning id`,
  [A, `RT-${++n}`, extra.name ?? `Return test ${n}`, type, unit, extra.batches ?? false])
const FG = await product('FINISHED_GOOD', 'PCS', { name: 'Basin with returnable mould' })
const RAW = await product('RAW_MATERIAL', 'KG', { name: 'Clay body' })            // consumed normally
const MOULD = await product('COMPONENT', 'PCS', { name: 'Returnable mould insert' }) // marked: 2 per unit
const OFFCUT = await product('RAW_MATERIAL', 'KG', { name: 'Recoverable trim' })     // marked: 0.125 KG per unit (decimals)
const LOTTED = await product('COMPONENT', 'PCS', { name: 'Batch-tracked carrier', batches: true }) // marked, batch-tracked
const item = (p, q, extra = {}) => ({ component_product_id: p, quantity_required: q, unit: null, wastage_percentage: extra.w ?? 0, notes: extra.notes ?? null,
  ...(extra.ret === undefined ? {} : { return_to_stock: extra.ret }) })
// Opening stock for the consumed material only.
await db.exec('reset role')
await db.query(`select private.post_movement($1, 'OPENING_STOCK', private.ensure_batch($1, $2, 'IN_HOUSE', null, null, null, 10, 'OPENING', null, $3, $4, false),
  $4, 5000, 10, 'OPENING', 'OPEN-RT', null, 'Opening stock for the return test', null, now(), 'OPENING', null)`, [A, RAW, W1, G1])

const saveBom = (fg, items, bomId = null) => op(`select public.production_save_bom($1, $2, rls_test.today(), null, 1, null, $3::jsonb, gen_random_uuid())`,
  [bomId, fg, JSON.stringify(items)])
const flags = (bomId) => val(`select jsonb_object_agg(component_product_id::text, return_to_stock) from public.bom_items where bom_id = $1`, [bomId])

console.log('\nThe flag on BOM lines')
ok('existing BOM lines and order material lines default to false', preBoms > 0 && preOrderLines > 0
  && (await val(`select count(*)::int from public.bom_items where return_to_stock`)) === 0
  && (await val(`select count(*)::int from public.production_order_materials where return_to_stock`)) === 0)
const plain = await saveBom(await product('FINISHED_GOOD', 'PCS'), [item(RAW, 1)])
ok('1. a component saved without the setting is unchecked', (await flags(plain.bom_id))[RAW] === false)
const bad = await request('op', `select public.production_save_bom(null, $1, rls_test.today(), null, 1, null, $2::jsonb, gen_random_uuid())`,
  [await product('FINISHED_GOOD', 'PCS'), JSON.stringify([{ ...item(RAW, 1), return_to_stock: 'yes' }])])
ok('the setting must be true or false', /Subtract \/ Return to Inventory must be true or false/.test(bad.error ?? ''), bad)
const draft = await saveBom(FG, [item(RAW, 3, { ret: false }), item(MOULD, 2, { ret: true }), item(OFFCUT, 0.125, { ret: true }), item(LOTTED, 1, { ret: true })])
const BOM = draft.bom_id
const f1 = await flags(BOM)
ok('11. components keep their own settings (one consumed, three returned)', f1[RAW] === false && f1[MOULD] === true && f1[OFFCUT] === true && f1[LOTTED] === true, f1)
// Re-save the draft without stating the flag (as the BOM editor / bulk changes / import do): kept.
await saveBom(FG, [item(RAW, 3), item(MOULD, 2), item(OFFCUT, 0.125), item(LOTTED, 1)], BOM)
ok('2. saving again without the setting keeps it (editing, bulk changes, imports)', JSON.stringify(await flags(BOM)) === JSON.stringify(f1), await flags(BOM))
const listed = await as('op', `select jsonb_object_agg(component_product_id::text, return_to_stock) from public.bom_item_list where bom_id = $1`, [BOM])
ok('2. reopening shows it: bom_item_list returns the setting per line', JSON.stringify(listed) === JSON.stringify(f1), listed)
await op(`select public.production_bom_activate($1, null)`, [BOM])
const snap = (await rows(`select unit_cost::numeric as u, total_cost::numeric as t, line_count, missing_count, status, lines from public.bom_cost_snapshots where bom_id = $1`, [BOM]))[0]
const masterRaw = Number(await val(`select master_cost from public.product_master_list where id = $1`, [RAW]))
ok('1. BOM cost snapshot: returned components are listed but not costed (cost = consumed clay only, 3 × Product Master Cost)',
  snap && Number(snap.u) === 3 * masterRaw && snap.line_count === 1 && snap.missing_count === 0 && snap.status === 'COMPLETE'
  && snap.lines.length === 4 && snap.lines.filter((l) => l.return_to_stock).length === 3 && snap.lines.filter((l) => l.return_to_stock).every((l) => l.line_cost === null), snap)
const listCost = await as('op', `select bom_unit_cost::numeric from public.bom_cost_list where bom_id = $1`, [BOM])
ok('1. BOM list cost (bom_cost_list) shows the same figure', Number(listCost) === 3 * masterRaw, listCost)
const v2 = await op(`select public.production_new_bom_version($1, gen_random_uuid())`, [BOM])
ok('2. a new BOM version copies the setting', JSON.stringify(await flags(v2.bom_id)) === JSON.stringify(f1), await flags(v2.bom_id))
// Changing it on the new draft version does not touch the active version (a template for others).
const before = await val(`select md5(string_agg(to_jsonb(i)::text, '|' order by i.id)) from public.bom_items i where bom_id = $1`, [BOM])
await saveBom(FG, [item(RAW, 3, { ret: true }), item(MOULD, 2, { ret: false }), item(OFFCUT, 0.125), item(LOTTED, 1)], v2.bom_id)
ok('13. changing the setting on another BOM version leaves the original BOM unchanged', before === await val(`select md5(string_agg(to_jsonb(i)::text, '|' order by i.id)) from public.bom_items i where bom_id = $1`, [BOM])
  && (await flags(v2.bom_id))[RAW] === true)

// Generate Multiple from this BOM as base and template: the generated copy may change the flag; the template stays.
const EX = await product('FINISHED_GOOD', 'PCS')
const tplBefore = await val(`select md5(string_agg(to_jsonb(i)::text, '|' order by i.id)) from public.bom_items i where bom_id = $1`, [BOM])
const gen = await request('op', `select public.bom_generate_multiple($1::jsonb, $2::jsonb, gen_random_uuid())`, [JSON.stringify({ bom_id: BOM }),
  JSON.stringify([{ product_id: EX, bom: { output_quantity: 1 }, template_bom_id: BOM, items: [item(RAW, 3, { ret: true }), item(MOULD, 2, { ret: false })] }])])
const genBom = gen.value?.products?.[0]?.bom_id
const gf = genBom ? await flags(genBom) : null
ok('generated BOM saves its own settings', !gen.error && gf?.[RAW] === true && gf?.[MOULD] === false, gen.error ?? gf)
ok('13. the template / base BOM is unchanged by Generate Multiple', tplBefore === await val(`select md5(string_agg(to_jsonb(i)::text, '|' order by i.id)) from public.bom_items i where bom_id = $1`, [BOM]))

// ---- Production ------------------------------------------------------------------------------------------------------------------------------
console.log('\nProduction')
const order = async (qty) => {
  const r = await op(`select public.production_order_v2_save(null, $1::jsonb, gen_random_uuid())`, [JSON.stringify({ product_id: FG, planned_quantity: qty, production_date: today, warehouse_id: W1 })])
  return r.order_id ?? r.production_order_id
}
const lines = (o) => rows(`select m.component_product_id::text as c, m.return_to_stock as r, m.issued_quantity::numeric as issued from public.production_order_materials m where m.production_order_id = $1`, [o])
const reserved = (o, p) => val(`select coalesce(sum(quantity), 0)::numeric from public.stock_reservations where reference_id = $1 and product_id = $2 and reservation_status in ('ACTIVE', 'PARTIALLY_FULFILLED')`, [o, p])
const onHand = (p) => val(`select coalesce(sum(on_hand), 0)::numeric from public.inventory_balances where product_id = $1`, [p])
const credits = (o) => rows(`select c.component_product_id::text as c, c.quantity::numeric as q, c.unit, c.status, c.location_id::text as loc, c.bom_id::text as bom,
    c.credit_kind as kind, c.unit_cost::numeric as uc, c.total_value::numeric as tv, c.valuation_source as src, c.needs_review as rev, c.recovery_reason as reason,
    c.confirmed_by::text as cb, c.confirmed_at, t.unit_cost::numeric as tuc, t.reason as treason,
    t.transaction_type, t.direction, t.quantity::numeric as tq, t.unit as tu, t.reference_type, t.reference_id::text as ref, t.reference_number, t.document_type,
    t.created_by::text as by, t.location_id::text as tloc, t.company_id::text as co, t.transaction_date, t.transaction_number, c.inventory_transaction_id::text as tx
  from public.production_component_returns c join public.inventory_transactions t on t.id = c.inventory_transaction_id where c.production_order_id = $1 order by t.transaction_number`, [o])

const O1 = await order(100)
const l1 = await lines(O1)
ok('order material lines take the setting from the BOM', l1.find((x) => x.c === MOULD)?.r === true && l1.find((x) => x.c === RAW)?.r === false, l1)
ok('3. marked components are never reserved', Number(await reserved(O1, MOULD)) === 0 && Number(await reserved(O1, OFFCUT)) === 0 && Number(await reserved(O1, RAW)) > 0)
const req = await as('op', `select public.production_order_v2_requirements($1)`, [O1])
const reqM = req.find((x) => x.component_product_id === MOULD)
ok('requirements: marked line flagged, never a shortage', reqM?.return_to_stock === true && Number(reqM.shortage) === 0 && req.find((x) => x.component_product_id === RAW)?.return_to_stock === false, reqM)
const prev = await as('op', `select public.production_v2_preview($1, 100, $2)`, [FG, W1])
ok('preview: marked lines flagged without a shortage (nothing in stock)', prev.lines.find((x) => x.component_product_id === MOULD)?.return_to_stock === true
  && Number(prev.lines.find((x) => x.component_product_id === MOULD)?.shortage) === 0 && !JSON.stringify(prev.warnings).includes('RT-3'), prev)

const rawBefore = Number(await onHand(RAW))
const moldBefore = Number(await onHand(MOULD))
const key = crypto.randomUUID()
const complete = (o, data, k = crypto.randomUUID(), user = 'op') => request(user, `select public.production_order_v2_complete($1, $2::jsonb, $3::uuid)`, [o, JSON.stringify(data), k])
const c1 = await complete(O1, { actual_quantity: 60, production_date: today }, key)
ok('completion of 60 of 100 planned succeeds', !c1.error, c1)
const cr1 = await credits(O1)
const byC = (list, c) => list.find((x) => x.c === c)
ok('6. partial production: 2 PCS × 60 produced = 120 PCS credited (not 200 planned)', Number(byC(cr1, MOULD)?.q) === 120 && byC(cr1, MOULD)?.unit === 'PCS', cr1)
ok('6. decimals: 0.125 KG × 60 = 7.5 KG credited', Number(byC(cr1, OFFCUT)?.q) === 7.5, cr1)
ok('batch-tracked marked component credited into a batch named after the order', Number(byC(cr1, LOTTED)?.q) === 60
  && (await val(`select b.batch_number from public.production_component_returns c join public.inventory_batches b on b.id = c.batch_id where c.production_order_id = $1 and c.component_product_id = $2`, [O1, LOTTED]))
     === (await val(`select production_order_number from public.production_orders where id = $1`, [O1])))
ok('3. marked components were not consumed (no issue, issued quantity 0)', (await val(`select count(*)::int from public.inventory_transactions where reference_id = $1 and transaction_type = 'PRODUCTION_ISSUE' and product_id in ($2, $3, $4)`, [O1, MOULD, OFFCUT, LOTTED])) === 0
  && (await lines(O1)).filter((x) => x.r).every((x) => Number(x.issued) === 0))
ok('4. the unmarked component was consumed as before (3 KG × 60 = 180 KG)', rawBefore - Number(await onHand(RAW)) === 180
  && Number((await lines(O1)).find((x) => x.c === RAW).issued) === 180)
ok('5./6. stock of the marked component rose by the credit', Number(await onHand(MOULD)) - moldBefore === 120)
const m1 = byC(cr1, MOULD)
const defaultLoc = await val(`select private.production_v2_default_location($1)::text`, [W1])
ok('ledger entry: type PRODUCTION_COMPONENT_RETURN (+), product, company, location, quantity, unit, order reference, document, user, date',
  m1.transaction_type === 'PRODUCTION_COMPONENT_RETURN' && m1.direction === 1 && Number(m1.tq) === 120 && m1.tu === 'PCS' && m1.co === A
  && m1.tloc === defaultLoc && m1.loc === defaultLoc && m1.reference_type === 'PRODUCTION_ORDER' && m1.ref === O1 && m1.document_type === 'PRODUCTION'
  && m1.by === OP && m1.bom === BOM && m1.transaction_date !== null, m1)
ok('audit metadata: production.components_returned with the receipt and quantities', (await val(`select count(*)::int from public.audit_logs where action = 'production.components_returned' and resource_id = $1
  and jsonb_array_length(metadata -> 'components') = 3`, [O1])) === 1)
ok('the completion result lists the returned components and their transactions', (c1.value?.returned ?? []).length === 3
  && (c1.value.transaction_numbers ?? []).includes(m1.transaction_number), c1.value?.returned)
const cost = await rows(`select row_data from private.production_cost_rows($1, rls_test.today(), rls_test.today(), $2) where row_data ->> 'order_id' = $3`, [A, FG, O1])
const cr = cost[0]?.row_data
ok('production cost report: the standard estimate counts only consumed components (3 KG × 10 × 60 = 1800); actual 1800; no false variance',
  Number(cr?.standard_estimate_for_output) === 1800 && Number(cr?.material_cost) === 1800 && Number(cr?.variance) === 0, cr)
ok('the stock movements list shows the credit with the order reference', (await as('op', `select count(*)::int from public.inventory_transaction_list where transaction_type = 'PRODUCTION_COMPONENT_RETURN' and reference_number = $1`, [m1.reference_number])) === 3)

// Retries.
const again = await complete(O1, { actual_quantity: 60, production_date: today }, key)
ok('7. retrying the completion (same request) returns the first result and credits nothing more', !again.error && (await credits(O1)).length === 3 && Number(await onHand(MOULD)) - moldBefore === 120, again)
const second = await complete(O1, { actual_quantity: 60, production_date: today })
ok('7. a second completion is refused; still one credit per component', Boolean(second.error) && (await credits(O1)).length === 3, second)
const dupe = await request(null, `select 1`) // (anon session, harmless) — the unique key is checked directly below
await db.exec('reset role')
let dupErr = null
try {
  await db.query(`insert into public.production_component_returns select * from jsonb_populate_record(null::public.production_component_returns,
    (select to_jsonb(c) || jsonb_build_object('id', gen_random_uuid()) from public.production_component_returns c where production_order_id = $1 limit 1))`, [O1])
} catch (e) { dupErr = e.message }
ok('7. the database refuses a second credit for the same receipt and component', /production_component_returns_once/.test(dupErr ?? ''), dupErr ?? dupe)

// Full production.
const O2 = await order(10)
await complete(O2, { actual_quantity: 10, production_date: today })
const cr2 = await credits(O2)
ok('5. full production: 2 PCS × 10 = 20 PCS, 0.125 × 10 = 1.25 KG', Number(byC(cr2, MOULD)?.q) === 20 && Number(byC(cr2, OFFCUT)?.q) === 1.25, cr2)
// Rejected units count as produced; wasted units do not.
const O3 = await order(10)
await complete(O3, { actual_quantity: 8, rejected_quantity: 3, wastage_quantity: 2, production_date: today })
ok('accepted output only: 8 produced, 3 rejected, 2 wasted → 5 accepted × 2 = 10 PCS (rejected and wasted units credit nothing)',
  Number(byC(await credits(O3), MOULD)?.q) === 10 && Number(byC(await credits(O3), OFFCUT)?.q) === 0.625, await credits(O3))
const O3b = await order(4)
await complete(O3b, { actual_quantity: 2, rejected_quantity: 2, production_date: today })
ok('all output rejected → no credit at all', (await credits(O3b)).length === 0, await credits(O3b))

// The ERP's quantity rule (private.plan_qty, as the material standard): whole pieces rounded up.
const FG_HALF = await product('FINISHED_GOOD', 'PCS', { name: 'Half insert basin' })
const half = await op(`select public.production_save_bom(null, $1, rls_test.today(), null, 2, null, $2::jsonb, gen_random_uuid())`, [FG_HALF, JSON.stringify([item(RAW, 1, { ret: false }), item(MOULD, 1, { ret: true })])])
await op(`select public.production_bom_activate($1, null)`, [half.bom_id])
const OH = (await op(`select public.production_order_v2_save(null, $1::jsonb, gen_random_uuid())`, [JSON.stringify({ product_id: FG_HALF, planned_quantity: 4, production_date: today, warehouse_id: W1 })])).order_id
await complete(OH, { actual_quantity: 3, production_date: today })
const stdRule = await val(`select private.plan_qty(1.0 * 3 / 2, 'PCS')`)
ok('4. rounding follows the existing rule: 1 PCS per 2 units × 3 accepted = 1.5 → 2 PCS (private.plan_qty, as the material standard)',
  Number(byC(await credits(OH), MOULD)?.q) === 2 && Number(stdRule) === 2, await credits(OH))

// 5. Expiry-tracked returned component: batch and expiry entered at completion.
const EXP = await op(`insert into public.products (company_id, sku, product_name, product_type, default_source_type, base_unit, status, standard_cost, gst_rate, hsn_code,
    track_batches, track_expiry) values ($1, 'RT-EXP', 'Returned resin (expiry)', 'RAW_MATERIAL', 'IN_HOUSE', 'KG', 'ACTIVE', 10, 18, '3907', true, true) returning id`, [A])
const FG_EXP = await product('FINISHED_GOOD', 'PCS', { name: 'Basin with resin recovery' })
const eb = await saveBom(FG_EXP, [item(RAW, 1, { ret: false }), item(EXP, 0.25, { ret: true })])
await op(`select public.production_bom_activate($1, null)`, [eb.bom_id])
const OE = (await op(`select public.production_order_v2_save(null, $1::jsonb, gen_random_uuid())`, [JSON.stringify({ product_id: FG_EXP, planned_quantity: 8, production_date: today, warehouse_id: W1 })])).order_id
const req2 = await as('op', `select public.production_order_v2_requirements($1)`, [OE])
const expLine = req2.find((x) => x.component_product_id === EXP)
ok('5. requirements tell the screen the returned component tracks batch and expiry', expLine?.track_batches === true && expLine?.track_expiry === true, expLine)
const receipts = () => val(`select count(*)::int from public.production_output_receipts where production_order_id = $1`, [OE])
const noExp = await complete(OE, { actual_quantity: 8, production_date: today })
ok('5. without an expiry date the completion is refused before anything is posted', /tracks expiry: enter the expiry date/.test(noExp.error ?? '') && (await receipts()) === 0, noExp)
const pastExp = await complete(OE, { actual_quantity: 8, production_date: today, returns: [{ order_material_id: expLine.order_material_id, batch_number: 'RES-01', expiry_date: '2020-01-01' }] })
ok('5. an expiry before the production date is refused', /cannot expire before the production date/.test(pastExp.error ?? '') && (await receipts()) === 0, pastExp)
const badBatch = await complete(OE, { actual_quantity: 8, production_date: today, returns: [{ order_material_id: expLine.order_material_id, batch_number: 'bad batch!', expiry_date: '2099-01-01' }] })
ok('5. an invalid batch number is refused', /batch numbers may contain/.test(badBatch.error ?? '') && (await receipts()) === 0, badBatch)
const okExp = await complete(OE, { actual_quantity: 8, production_date: today, returns: [{ order_material_id: expLine.order_material_id, batch_number: 'RES-01', expiry_date: '2099-01-01' }] })
const lotE = (await rows(`select b.batch_number, b.expiry_date::text as exp, c.quantity::numeric as q from public.production_component_returns c join public.inventory_batches b on b.id = c.batch_id
  where c.production_order_id = $1`, [OE]))[0]
ok('5. with batch and expiry the credit goes into that batch (0.25 × 8 = 2 KG, batch RES-01, expiry 2099-01-01)',
  !okExp.error && lotE?.batch_number === 'RES-01' && lotE?.exp === '2099-01-01' && Number(lotE?.q) === 2, okExp.error ?? lotE)
const OE2 = (await op(`select public.production_order_v2_save(null, $1::jsonb, gen_random_uuid())`, [JSON.stringify({ product_id: FG_EXP, planned_quantity: 2, production_date: today, warehouse_id: W1 })])).order_id
await op(`select public.production_order_action($1, 'START', null)`, [OE2])
await request('op', `select public.production_issue_materials($1::uuid, $2::jsonb, null, null, null, gen_random_uuid())`, [OE2, JSON.stringify([{ order_material_id:
  await val(`select id::text from public.production_order_materials where production_order_id = $1 and component_product_id = $2`, [OE2, RAW]), quantity: 2,
  ...(await rows(`select batch_id::text, location_id::text from public.inventory_balances where product_id = $1 and on_hand > 0 limit 1`, [RAW]))[0] }])])
const legacyExp = await request('op', `select public.production_receive_output($1, 2, 0, 0, $2::uuid, null, null, null, null, rls_test.today(), null, 'ACCEPTED', null, null, null, gen_random_uuid())`, [OE2, defaultLoc])
ok('5. step-by-step output of an expiry-tracked return is refused with a clear message (no expiry can be entered there)',
  /record this production with "Complete production" and enter the expiry date/.test(legacyExp.error ?? ''), legacyExp)

// Cancelled production: no credit.
const O4 = await order(5)
const cancel4 = await request('op', `select public.production_order_action($1, 'CANCEL', 'Not needed any more')`, [O4])
ok('8. a cancelled order (never produced) has no credit', !cancel4.error && (await credits(O4)).length === 0, cancel4)
const cancelDone = await request('op', `select public.production_order_action($1, 'CANCEL', 'Try to cancel after completion')`, [O2])
ok('8. a completed order cannot be cancelled while its output (and credit) is posted', Boolean(cancelDone.error) && (await credits(O2)).every((x) => x.status === 'POSTED'), cancelDone)

// Reversal: reopen (correction) reverses the output and the credits; then cancel.
console.log('\nReversal and cancellation')
const moldBeforeRev = Number(await onHand(MOULD))
const reopen = await request('op', `select public.production_order_v2_correct($1, 'Recorded against the wrong order', null, gen_random_uuid())`, [O2])
const cr2b = await credits(O2)
ok('9. reversing the production reverses each credit (status REVERSED)', !reopen.error && cr2b.length === 3 && cr2b.every((x) => x.status === 'REVERSED'), reopen.error ?? cr2b)
const link = await rows(`select r.transaction_type, r.direction, r.quantity::numeric as q, r.reversal_of_transaction_id::text as of from public.inventory_transactions r
  where r.reversal_of_transaction_id = $1`, [byC(cr2, MOULD).tx])
ok('9. the reversal is a linked REVERSAL debit of the same quantity; the original entry is kept', link.length === 1 && link[0].transaction_type === 'REVERSAL' && link[0].direction === -1
  && Number(link[0].q) === 20 && (await val(`select count(*)::int from public.inventory_transactions where id = $1`, [byC(cr2, MOULD).tx])) === 1, link)
ok('9. stock back to before the credit', moldBeforeRev - Number(await onHand(MOULD)) === 20)
ok('reversal recorded in the audit log', (await val(`select count(*)::int from public.audit_logs where action = 'production.component_returns_reversed' and resource_id = $1`, [O2])) === 1)
const cancel2 = await request('op', `select public.production_order_action($1, 'CANCEL', 'Cancelled after correction')`, [O2])
ok('8./9. the reopened order can be cancelled; no credit is posted again', !cancel2.error && (await credits(O2)).every((x) => x.status === 'REVERSED')
  && (await val(`select count(*)::int from public.production_component_returns where production_order_id = $1`, [O2])) === 3, cancel2)
const cancelAgain = await request('op', `select public.production_order_action($1, 'CANCEL', 'Cancel once more')`, [O2])
ok('10. cancelling again is refused; no second reversal', Boolean(cancelAgain.error)
  && (await val(`select count(*)::int from public.inventory_transactions where reversal_of_transaction_id = $1`, [byC(cr2, MOULD).tx])) === 1, cancelAgain)
await db.exec('reset role')
let rev2 = null
try { await db.query(`select private.reverse_ledger_transaction($1, $2, 'Second reversal attempt')`, [A, byC(cr2, MOULD).tx]) } catch (e) { rev2 = e.message }
ok('10. the ledger refuses to reverse the credit twice', /already been reversed/.test(rev2 ?? ''), rev2)
let mutate = null
try { await db.query(`update public.production_component_returns set quantity = 1 where production_order_id = $1`, [O2]) } catch (e) { mutate = e.message }
let del = null
try { await db.query(`delete from public.production_component_returns where production_order_id = $1`, [O2]) } catch (e) { del = e.message }
ok('credit records cannot be edited or deleted (history kept)', /cannot be changed/.test(mutate ?? '') && /cannot be deleted/.test(del ?? ''), { mutate, del })

// Correct with new figures: old credits reversed, new credit for the corrected quantity.
const corr = await request('op', `select public.production_order_v2_correct($1, 'Actual quantity was 50', $2::jsonb, gen_random_uuid())`, [O1, JSON.stringify({ actual_quantity: 50, production_date: today })])
const cr1b = await credits(O1)
ok('a correction reverses the 120 PCS credit and posts 100 PCS for the corrected 50 units', !corr.error && cr1b.filter((x) => x.c === MOULD).map((x) => `${Number(x.q)}:${x.status}`).sort().join(',') === '100:POSTED,120:REVERSED', corr.error ?? cr1b)

// Step-by-step path: Receive output / Reverse output.
console.log('\nStep-by-step output')
const O5 = await order(4)
await op(`select public.production_order_action($1, 'START', null)`, [O5])
const issue = (lines) => request('op', `select public.production_issue_materials($1::uuid, $2::jsonb, null, null, null, gen_random_uuid())`, [O5, JSON.stringify(lines)])
const issuedRaw = await issue([{ order_material_id: await val(`select id::text from public.production_order_materials where production_order_id = $1 and component_product_id = $2`, [O5, RAW]), quantity: 12, ...(await rows(`select batch_id::text, location_id::text from public.inventory_balances where product_id = $1 and on_hand > 0 limit 1`, [RAW]))[0] }])
ok('4. step by step: the unmarked component is issued as before', !issuedRaw.error, issuedRaw)
const issueTry = await issue([{ order_material_id: await val(`select id::text from public.production_order_materials where production_order_id = $1 and component_product_id = $2`, [O5, MOULD]), quantity: 1, ...(await rows(`select batch_id::text, location_id::text from public.inventory_balances where product_id = $1 and on_hand > 0 limit 1`, [MOULD]))[0] }])
ok('3. issuing a marked component is refused', (issueTry.error ?? '').includes('marked Subtract / Return to Inventory'), issueTry)
const rec = await request('op', `select public.production_receive_output($1, 3, 0, 0, $2::uuid, null, null, null, null, rls_test.today(), null, 'ACCEPTED', null, null, null, gen_random_uuid())`, [O5, defaultLoc])
ok('receiving output step by step also credits marked components (2 × 3 = 6 PCS)', !rec.error && Number(byC(await credits(O5), MOULD)?.q) === 6, rec.error ?? await credits(O5))
const recId = await val(`select id::text from public.production_output_receipts where production_order_id = $1`, [O5])
const unrec = await request('op', `select public.production_reverse_output($1, 'Counted twice', gen_random_uuid())`, [recId])
ok('reversing that output step by step reverses its credits', !unrec.error && (await credits(O5)).every((x) => x.status === 'REVERSED'), unrec.error ?? await credits(O5))

// Credit cannot be taken back once the stock is gone: the reversal is refused, nothing changes.
const O6 = await order(1)
await complete(O6, { actual_quantity: 1, production_date: today })
await db.exec('reset role')
const loc6 = (await credits(O6)).find((x) => x.c === MOULD)
await db.query(`select private.post_movement($1, 'ADJUSTMENT_OUT', b.batch_id, b.location_id, b.on_hand, null, 'ADJUSTMENT', 'TEST-OUT', null, 'Remove all stock for the test', null, now(), 'ADJUSTMENT', null)
  from public.inventory_balances b where b.product_id = $2 and b.on_hand > 0`, [A, MOULD])
const stuck = await request('op', `select public.production_order_v2_correct($1, 'Undo after the stock was used', null, gen_random_uuid())`, [O6])
ok('if the returned stock was used meanwhile, reversing is refused and nothing changes', /can no longer be taken back out of stock/.test(stuck.error ?? '') && (await credits(O6)).every((x) => x.status === 'POSTED'), stuck.error ?? loc6)

// ---- Valuation, finished goods cost, rejected recovery, cumulative rounding, reversal at original value -------------------------------
console.log('\nValuation')
await db.exec('reset role')
const opening = async (p, qty, cost, batch = null) => db.query(`select private.post_movement($1, 'OPENING_STOCK', private.ensure_batch($1, $2, 'IN_HOUSE', $5::text, null, null, $4::numeric,
  'OPENING', null, $3, $6, false), $6, $7::numeric, $4::numeric, 'OPENING', 'OPEN-VAL', null, 'Opening stock (valuation test)', null, now(), 'OPENING', null)`,
  [A, p, W1, cost, batch, defaultLoc, qty])
const totalValue = () => val(`select coalesce(sum(stock_value), 0)::numeric from public.inventory_balance_value where company_id = $1`, [A])
const newOrder = async (fg, qty) => (await op(`select public.production_order_v2_save(null, $1::jsonb, gen_random_uuid())`, [JSON.stringify({ product_id: fg, planned_quantity: qty, production_date: today, warehouse_id: W1 })])).order_id
const bomFor = async (fg, items) => { const b = await saveBom(fg, items); await op(`select public.production_bom_activate($1, null)`, [b.bom_id]); return b.bom_id }
// Finished goods cost of the posted receipt: receipt and ledger unit cost; the recovered value = its credits' value.
const fgCost = async (o) => (await rows(`select r.unit_cost::numeric as uc, t.unit_cost::numeric as tuc,
  (select sum(c.total_value) from public.production_component_returns c where c.output_receipt_id = r.id)::numeric as recovered
  from public.production_output_receipts r left join public.inventory_transactions t on t.id = r.good_transaction_id
  where r.production_order_id = $1 and r.status = 'POSTED'`, [o]))[0]
const lotCost = async (p) => val(`select private.lot_average_cost(c.batch_id) from public.production_component_returns c where c.component_product_id = $1 order by c.created_at desc limit 1`, [p])
// A clay with a known cost for these scenarios (10 per KG).
const CLAY = await product('RAW_MATERIAL', 'KG', { name: 'Costed clay' })
await opening(CLAY, 10000, 10)

// 1. Lot weighted average: the returned component's lot already holds costed stock (100 @ 40).
const CO = await product('COMPONENT', 'PCS', { name: 'Recovered fixture (lot cost 40)' })
await opening(CO, 100, 40)
const FG_V = await product('FINISHED_GOOD', 'PCS', { name: 'Valuation basin' })
await bomFor(FG_V, [item(CLAY, 10, { ret: false }), item(CO, 1, { ret: true })])
const tv0 = Number(await totalValue())
const OV = await newOrder(FG_V, 10)
const cv = await complete(OV, { actual_quantity: 10, production_date: today })
const crV = byC(await credits(OV), CO)
const fv = await fgCost(OV)
ok('weighted average: the credit is valued at the receiving lot\'s weighted-average cost (40, LOT_WEIGHTED_AVERAGE), recorded on the credit and its ledger entry',
  !cv.error && Number(crV?.uc) === 40 && Number(crV?.tv) === 400 && crV?.src === 'LOT_WEIGHTED_AVERAGE' && crV?.rev === false && Number(crV?.tuc) === 40, cv.error ?? crV)
ok('finished goods carry the net cost: (1000 consumed − 400 recovered) ÷ 10 = 60, on the receipt and the ledger entry',
  Number(cv.value?.consumed_material_cost) === 1000 && Number(fv.recovered) === 400 && Number(fv.uc) === 60 && Number(fv.tuc) === 60, fv)
ok('no artificial inventory gain: total stock value unchanged (−1000 clay, +600 finished goods, +400 returned)', Number(await totalValue()) === tv0, { before: tv0, after: Number(await totalValue()) })
ok('costed returns take part in valuation: the lot\'s weighted average stays 40 (110 × 40)', Number(await lotCost(CO)) === 40)
ok('the completion result reports consumed cost, recovered value and each credit\'s valuation', Number(cv.value?.consumed_material_cost) === 1000
  && Number(cv.value?.recovered_component_value) === 400 && cv.value?.returned?.[0]?.valuation_source === 'LOT_WEIGHTED_AVERAGE', cv.value)

// 2. Product weighted average: batch-tracked component credited into a new batch; other batches of it are valued (30).
const BT = await op(`insert into public.products (company_id, sku, product_name, product_type, default_source_type, base_unit, status, standard_cost, gst_rate, hsn_code, track_batches)
  values ($1, 'RT-BT', 'Batch carrier (valued elsewhere)', 'COMPONENT', 'IN_HOUSE', 'PCS', 'ACTIVE', 99, 18, '3923', true) returning id`, [A])
await db.exec('reset role')
await opening(BT, 50, 30, 'BT-OPEN')
const FG_P = await product('FINISHED_GOOD', 'PCS', { name: 'Product-average basin' })
await bomFor(FG_P, [item(CLAY, 10, { ret: false }), item(BT, 1, { ret: true })])
const OP_ = await newOrder(FG_P, 5)
await complete(OP_, { actual_quantity: 5, production_date: today })
const crP = byC(await credits(OP_), BT)
ok('fallback 1: a new batch has no cost yet → the product\'s weighted average over its valued stock (30, PRODUCT_WEIGHTED_AVERAGE)',
  Number(crP?.uc) === 30 && crP?.src === 'PRODUCT_WEIGHTED_AVERAGE' && Number((await fgCost(OP_)).uc) === 70, { crP, fg: await fgCost(OP_) })

// 3. Product Master cost: no stock of the component at all.
const MC = await product('COMPONENT', 'PCS', { name: 'Master-cost insert' })
const masterMC = Number(await val(`select master_cost from public.product_master_list where id = $1`, [MC]))
const FG_M = await product('FINISHED_GOOD', 'PCS', { name: 'Master-cost basin' })
await bomFor(FG_M, [item(CLAY, 10, { ret: false }), item(MC, 2, { ret: true })])
const OM = await newOrder(FG_M, 4)
await complete(OM, { actual_quantity: 4, production_date: today })
const crM = byC(await credits(OM), MC)
ok(`fallback 2: no stock → Product Master cost (${masterMC}, PRODUCT_MASTER); finished goods (400 − 8 × ${masterMC}) ÷ 4`,
  masterMC > 0 && Number(crM?.uc) === masterMC && crM?.src === 'PRODUCT_MASTER' && Number((await fgCost(OM)).uc) === (400 - 8 * masterMC) / 4, crM)

// 4. Unknown cost: no stock and no Product Master cost → unvalued, flagged, finished goods not reduced.
const UC = await op(`insert into public.products (company_id, sku, product_name, product_type, default_source_type, base_unit, status, gst_rate, hsn_code)
  values ($1, 'RT-UC', 'Uncosted recovered part', 'COMPONENT', 'IN_HOUSE', 'PCS', 'ACTIVE', 18, '3923') returning id`, [A])
const FG_U = await product('FINISHED_GOOD', 'PCS', { name: 'Unknown-cost basin' })
await bomFor(FG_U, [item(CLAY, 10, { ret: false }), item(UC, 1, { ret: true })])
const OU = await newOrder(FG_U, 2)
const cu = await complete(OU, { actual_quantity: 2, production_date: today })
const crU = byC(await credits(OU), UC)
ok('unknown cost: credit posted unvalued (no unit cost, UNKNOWN_COST, needs review) — never at zero; finished goods keep the full 100 per unit',
  crU?.uc === null && crU?.tv === null && crU?.src === 'UNKNOWN_COST' && crU?.rev === true && crU?.tuc === null && Number((await fgCost(OU)).uc) === 100
  && (cu.value?.warnings ?? []).some((w) => /need review/.test(w)), { crU, w: cu.value?.warnings })
ok('unknown cost: its lot is unvalued in stock valuation (never valued at zero)', (await val(`select count(*)::int from public.inventory_balance_value where product_id = $1 and unit_cost is null`, [UC])) > 0)

// 5. Recovered value above the consumed cost: capped, never a negative finished goods cost, never a gain.
const FG_C = await product('FINISHED_GOOD', 'PCS', { name: 'Capped basin' })
await bomFor(FG_C, [item(CLAY, 1, { ret: false }), item(CO, 1, { ret: true })])
const tvC = Number(await totalValue())
const OC = await newOrder(FG_C, 10)
await complete(OC, { actual_quantity: 10, production_date: today })
const crC = byC(await credits(OC), CO)
const fc = await fgCost(OC)
ok('cap: 10 × 40 = 400 recovered > 100 consumed → credit valued at 10 (…_CAPPED, needs review); finished goods 0, never negative',
  Number(crC?.uc) === 10 && Number(crC?.tv) === 100 && crC?.src === 'LOT_WEIGHTED_AVERAGE_CAPPED' && crC?.rev === true && Number(fc.uc) === 0 && Number(fc.recovered) === 100, { crC, fc })
ok('cap: total stock value unchanged (no artificial gain)', Number(await totalValue()) === tvC, { before: tvC, after: Number(await totalValue()) })

// 6. Consumed cost unknown (material lot without cost): credits unvalued, flagged.
const RAWX = await op(`insert into public.products (company_id, sku, product_name, product_type, default_source_type, base_unit, status, gst_rate, hsn_code)
  values ($1, 'RT-RAWX', 'Uncosted clay (no standard cost)', 'RAW_MATERIAL', 'IN_HOUSE', 'KG', 'ACTIVE', 18, '2508') returning id`, [A])
await db.exec('reset role')
await db.query(`select private.post_movement($1, 'OPENING_STOCK', private.ensure_batch($1, $2, 'IN_HOUSE', null, null, null, null, 'OPENING', null, $3, $4, false),
  $4, 100, null, 'OPENING', 'OPEN-X', null, 'Opening stock without cost', null, now(), 'OPENING', null)`, [A, RAWX, W1, defaultLoc])
const FG_X = await product('FINISHED_GOOD', 'PCS', { name: 'Unknown production cost basin' })
await bomFor(FG_X, [item(RAWX, 1, { ret: false }), item(CO, 1, { ret: true })])
const OX = await newOrder(FG_X, 3)
await complete(OX, { actual_quantity: 3, production_date: today })
const crX = byC(await credits(OX), CO)
ok('consumed cost unknown → credit unvalued (PRODUCTION_COST_UNKNOWN, needs review), finished goods cost unknown', crX?.uc === null && crX?.src === 'PRODUCTION_COST_UNKNOWN'
  && crX?.rev === true && (await fgCost(OX)).uc === null, crX)

// 7. Recovery from rejected units: optional, limited, with reason, user and time; a separate credit.
console.log('\nRecovery from rejected units')
const CO2 = await product('COMPONENT', 'PCS', { name: 'Recovered fixture B (lot cost 40)' })
await db.exec('reset role')
await opening(CO2, 100, 40)
const FG_R = await product('FINISHED_GOOD', 'PCS', { name: 'Recovery basin' })
await bomFor(FG_R, [item(CLAY, 10, { ret: false }), item(CO2, 1, { ret: true })])
const OR = await newOrder(FG_R, 10)
const mOR = await val(`select id::text from public.production_order_materials where production_order_id = $1 and component_product_id = $2`, [OR, CO2])
const recover = (qty, reason, extra = {}) => complete(OR, { actual_quantity: 10, rejected_quantity: 4, production_date: today, ...extra,
  returns: [{ order_material_id: mOR, recovered_from_rejected: qty, recovery_reason: reason }] })
const nRec = () => val(`select count(*)::int from public.production_output_receipts where production_order_id = $1`, [OR])
const tooMany = await recover('5', 'Recovered from cracked basins')
ok('limit: at most the BOM quantity for the rejected units (1 × 4 = 4); 5 is refused, nothing posted', /at most 4 PCS can be recovered from 4 rejected units/.test(tooMany.error ?? '') && (await nRec()) === 0, tooMany)
const frac = await recover('1.5', 'Recovered from cracked basins')
ok('UOM: whole pieces only for PCS', /whole pieces/.test(frac.error ?? '') && (await nRec()) === 0, frac)
const noReason = await recover('2', '  ')
ok('a reason is required when a quantity is recovered', /enter the reason for recovering components/.test(noReason.error ?? '') && (await nRec()) === 0, noReason)
const negative = await recover('-1', 'x')
ok('a negative recovery is refused', /cannot be negative/.test(negative.error ?? ''), negative)
const noRej = await complete(OR, { actual_quantity: 10, production_date: today, returns: [{ order_material_id: mOR, recovered_from_rejected: 1, recovery_reason: 'No rejects' }] })
ok('nothing can be recovered when no units were rejected', /no rejected units were entered/.test(noRej.error ?? '') && (await nRec()) === 0, noRej)
const okRec = await recover('3', 'Recovered from cracked basins')
const crR = await credits(OR)
const acc = crR.find((x) => x.kind === 'ACCEPTED_OUTPUT')
const rr = crR.find((x) => x.kind === 'REJECTED_RECOVERY')
ok('accepted output credited automatically (6 accepted × 1 = 6 PCS); the 4 rejected credit nothing by themselves', !okRec.error && Number(acc?.q) === 6, okRec.error ?? crR)
ok('the recovery is a separate, identifiable credit: 3 PCS, own ledger entry, reason, confirming user and time, same valuation (40)',
  Number(rr?.q) === 3 && rr?.tx !== acc?.tx && rr?.reason === 'Recovered from cracked basins' && rr?.cb === OP && rr?.confirmed_at !== null
  && /Recovered from rejected units of production .*cracked basins/.test(rr?.treason ?? '') && Number(rr?.uc) === 40, rr)
const fr = await fgCost(OR)
ok('finished goods: (1000 consumed − 6 × 40 − 3 × 40) ÷ 6 accepted = 106.6667', Number(fr.recovered) === 360 && Number(fr.uc) === 106.6667, fr)

// 8. Cumulative rounding across partial receipts: 1 PCS per 2 units, step receipts of 1 + 1 + 1 = what one receipt of 3 credits (2).
console.log('\nPartial receipts')
const OS = await newOrder(FG_HALF, 6)
await op(`select public.production_order_action($1, 'START', null)`, [OS])
await request('op', `select public.production_issue_materials($1::uuid, $2::jsonb, null, null, null, gen_random_uuid())`, [OS, JSON.stringify([{ order_material_id:
  await val(`select id::text from public.production_order_materials where production_order_id = $1 and component_product_id = $2`, [OS, RAW]), quantity: 2,
  ...(await rows(`select batch_id::text, location_id::text from public.inventory_balances where product_id = $1 and on_hand > 0 limit 1`, [RAW]))[0] }])])
const stepReceive = () => request('op', `select public.production_receive_output($1, 1, 0, 0, $2::uuid, null, null, null, null, rls_test.today(), null, 'ACCEPTED', null, null, null, gen_random_uuid())`, [OS, defaultLoc])
const steps = []
for (let i = 0; i < 3; i++) { const r = await stepReceive(); steps.push(r.error ?? Number((await val(`select coalesce(sum(quantity), 0)::numeric from public.production_component_returns where production_order_id = $1`, [OS])))) }
ok('cumulative rounding: receipts of 1 + 1 + 1 credit 1, then 0, then 1 — total 2, the same as one receipt of 3 (no over-credit from rounding up each time)',
  JSON.stringify(steps) === JSON.stringify([1, 1, 2]) && Number(byC(await credits(OH), MOULD)?.q) === 2, steps)
ok('step-by-step receipts stay accepted-only and are posted unvalued for review (their finished goods cost cannot be adjusted)',
  (await credits(OS)).every((x) => x.kind === 'ACCEPTED_OUTPUT' && x.src === 'NOT_VALUED_STEP_RECEIPT' && x.uc === null && x.rev === true))
const midRec = await val(`select id::text from public.production_output_receipts where production_order_id = $1 order by created_at, id offset 1 limit 1`, [OS])
await request('op', `select public.production_reverse_output($1, 'Second receipt was a mistake', gen_random_uuid())`, [midRec])
await stepReceive()
ok('after reversing one receipt, the next one tops the total up to the standard for the posted quantity (3 accepted → 2 in total)',
  Number(await val(`select coalesce(sum(quantity), 0)::numeric from public.production_component_returns where production_order_id = $1 and status = 'POSTED'`, [OS])) === 2)

// 9. Reversal at the ORIGINAL valuation, finished goods cost adjustment reversed with it.
console.log('\nReversal at original valuation')
await db.exec('reset role')
await opening(CO, 100, 100) // the lot's current average changes (no longer 40)
const lotNow = Number(await val(`select private.lot_average_cost(c.batch_id) from public.production_component_returns c where c.production_order_id = $1 limit 1`, [OV]))
const undo = await request('op', `select public.production_order_v2_correct($1, 'Counted the wrong basins', null, gen_random_uuid())`, [OV])
const revCredit = (await rows(`select r.unit_cost::numeric as uc, r.quantity::numeric as q from public.inventory_transactions r where r.reversal_of_transaction_id = $1`, [crV.tx]))[0]
const fgTx = await val(`select good_transaction_id::text from public.production_output_receipts where production_order_id = $1`, [OV])
const revFg = (await rows(`select r.unit_cost::numeric as uc from public.inventory_transactions r where r.reversal_of_transaction_id = $1`, [fgTx]))[0]
ok('the credit is reversed at its original quantity and unit cost (10 × 40), not the lot\'s current cost', !undo.error && lotNow !== 40 && Number(revCredit?.q) === 10 && Number(revCredit?.uc) === 40,
  undo.error ?? { lotNow, revCredit })
ok('the finished goods are reversed at their original net cost (60): the cost adjustment is undone with them', Number(revFg?.uc) === 60, revFg)
ok('the original credit and ledger entries are kept (status REVERSED)', (await credits(OV)).every((x) => x.status === 'REVERSED')
  && (await val(`select count(*)::int from public.inventory_transactions where id = $1`, [crV.tx])) === 1)

// 10. Reporting: production cost report.
const repRows = await rows(`select row_data from private.production_cost_rows($1, rls_test.today(), rls_test.today(), null)`, [A])
const repR = repRows.map((x) => x.row_data).find((x) => x.order_id === OR)
ok('report: consumed material cost, recovered value, rejected recovery, net cost and net cost per good unit',
  Number(repR?.material_cost) === 1000 && Number(repR?.recovered_value) === 360 && Number(repR?.rejected_recovery_value) === 120
  && Number(repR?.net_cost) === 640 && Number(repR?.cost_per_good_unit) === 106.6667 && repR?.recovered_components?.length === 2, repR)
const repU = repRows.map((x) => x.row_data).find((x) => x.order_id === OU)
ok('report: unvalued returned components are counted for review', repU?.unvalued_returns === 1 && repU?.recovered_components?.[0]?.needs_review === true, repU)

// ---- Security ---------------------------------------------------------------------------------------------------------------------------------
console.log('\nSecurity')
const bSees = await request('b_op', `select count(*)::int from public.production_component_returns`)
ok('12. company isolation: company B sees none of company A\'s credits', bSees.value === 0, bSees)
const bDo = await complete(O4, { actual_quantity: 1, production_date: today }, crypto.randomUUID(), 'b_op')
ok('12. company B cannot complete company A\'s order', Boolean(bDo.error), bDo)
const anonSees = await request(null, `select count(*) from public.production_component_returns`)
ok('12. anonymous users cannot read credits', Boolean(anonSees.error), anonSees)
const noRole = await val(`select r.code from public.roles r where not exists (select 1 from public.role_permissions rp join public.permissions p on p.id = rp.permission_id
  where rp.role_id = r.id and p.code in ('manufacturing.read')) order by r.code limit 1`)
if (noRole) {
  await db.exec(`reset role;
    insert into rls_test.ids (key, id) values ('rt_np', 'e7e5c800-0000-4000-8000-0000000000d9');
    insert into auth.users (id, email) values ('e7e5c800-0000-4000-8000-0000000000d9', 'rt_np@e7.example.invalid');
    update public.profiles set company_id = rls_test.id('company_a'), is_active = true where id = 'e7e5c800-0000-4000-8000-0000000000d9';
    insert into public.user_roles (user_id, company_id, role_id) values ('e7e5c800-0000-4000-8000-0000000000d9', rls_test.id('company_a'), (select id from public.roles where code = '${noRole}'))`)
  const np = await request('rt_np', `select count(*)::int from public.production_component_returns`)
  const npDo = await complete(O4, { actual_quantity: 1, production_date: today }, crypto.randomUUID(), 'rt_np')
  ok(`12. a ${noRole} user (no manufacturing.read) sees no credits and cannot record production`, np.value === 0 && Boolean(npDo.error), { np, npDo })
}
const clientWrite = await request('op', `insert into public.production_component_returns (company_id) values ($1)`, [A])
ok('12. clients cannot write credits directly', Boolean(clientWrite.error), clientWrite)
const fnGrants = await val(`select count(*)::int from information_schema.routine_privileges where routine_schema = 'private'
  and routine_name in ('production_receipt_component_returns', 'order_material_return_flag') and grantee in ('anon', 'authenticated', 'public')`)
ok('trigger functions are not callable by clients', fnGrants === 0)

// ---- ERP reset knows the table -----------------------------------------------------------------------------------------------------------------
ok('ERP reset classifies the new table (deleted before receipts and the ledger)', (await val(`select ord from private.erp_reset_tables() where table_name = 'production_component_returns'`)) === -1
  && (await val(`select count(*)::int from pg_tables t where t.schemaname = 'public' and t.tablename not in (select table_name from private.erp_reset_tables())
    and t.tablename = 'production_component_returns'`)) === 0)

// ---- Rollback ----------------------------------------------------------------------------------------------------------------------------------
const down = await read(path.join(root, 'supabase', 'rollback', `${NAME}_down.sql`))
let refused = null
try { await db.exec(down) } catch (e) { refused = e.message }
ok('rollback is refused once credits exist in the ledger (history is never deleted)', /cannot be rolled back/.test(refused ?? ''), refused)

await db.close()
// Fresh database: rollback without credits restores everything; re-apply works.
const db2 = new PGlite()
await db2.exec(await read(path.join(root, 'supabase', 'tests', 'local_supabase_shim.sql')))
for (const f of files.filter((x) => x < `${NAME}.sql`)) await db2.exec(await read(path.join(migDir, f)))
const fnSrc = async (name) => (await db2.query(`select string_agg(p.prosrc, '|' order by p.oid) as s from pg_proc p join pg_namespace n on n.oid = p.pronamespace where p.proname = $1`, [name])).rows[0].s
const viewSrc = async (name) => (await db2.query(`select pg_get_viewdef(('public.' || $1)::regclass) as s`, [name])).rows[0].s
const names = ['production_save_bom', 'production_new_bom_version', 'production_v2_post', 'production_v2_requirements', 'production_v2_preview', 'production_reserve_materials',
  'production_issue_materials', 'production_discrepancies', 'post_movement', 'erp_reset_tables']
const beforeSrc = {}
for (const x of names) beforeSrc[x] = await fnSrc(x)
const beforeViews = [await viewSrc('production_order_list'), await viewSrc('bom_item_list')]
await db2.exec(migration)
await db2.exec(down)
const same = []
for (const x of names) if ((await fnSrc(x)) !== beforeSrc[x]) same.push(x)
ok('rollback restores every function exactly', same.length === 0, same)
ok('rollback restores both views and removes the columns, table and triggers', JSON.stringify([await viewSrc('production_order_list'), await viewSrc('bom_item_list')]) === JSON.stringify(beforeViews)
  && (await db2.query(`select count(*)::int as n from information_schema.columns where column_name = 'return_to_stock'`)).rows[0].n === 0
  && (await db2.query(`select to_regclass('public.production_component_returns') as t`)).rows[0].t === null)
await db2.exec(migration)
ok('re-apply after rollback', (await db2.query(`select count(*)::int as n from information_schema.columns where column_name = 'return_to_stock' and table_name in ('bom_items', 'production_order_materials')`)).rows[0].n === 2)
await db2.close()

console.log(`\n${failed === 0 ? '✓' : '✗'} BOM return-to-stock check: ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
