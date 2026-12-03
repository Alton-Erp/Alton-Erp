// Sales order expiry date and automatic cancellation (migration 20261231091600): expiry date on create / edit (validation, audit),
// reminders, the IST midnight boundary, automatic cancellation of unfulfilled and partially dispatched orders through the existing
// cancellation logic (reservations released, no stock movement), review instead of cancellation for open pick lists and invoices,
// dispatch blocked on expired orders, extension, no reopening, failure and safe retry, idempotent repeated runs, permissions,
// company isolation, manual cancellation unchanged, rollback.
//
//   npm run test:db:so-expiry
//
// Local PGlite database only (throwaway, in memory). One committed transaction per call, as the app does.

import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { PGlite } from '@electric-sql/pglite'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const read = (p) => readFile(p, 'utf8')
const migDir = path.join(root, 'supabase', 'migrations')
const NAME = '20261231091600_sales_order_expiry'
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
const as = async (user, sql, params) => { const r = await request(user, sql, params); if (r.error) throw new Error(`${sql.slice(0, 90)}… → ${r.error}`); return r.value }
const A = await val(`select rls_test.id('company_a')::text`)
const W1 = await val(`select rls_test.id('w1')::text`)
const CUS = await val(`select rls_test.get('cus') ->> 'customer_id'`)
const today = await val(`select ((now() at time zone 'Asia/Kolkata')::date)::text`)
const addDays = (d, n) => { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10) }
const ist = (d, time) => `${d}T${time}+05:30`

const migration = await read(path.join(migDir, `${NAME}.sql`))
await db.exec(migration)
await db.exec(migration)
console.log(`✓ ${NAME} applied (twice)`)
// The customer PO expiry date (information only) is added by the next migration on top of this one.
const PO_NAME = '20261231091700_customer_po_expiry'
const poMigration = await read(path.join(migDir, `${PO_NAME}.sql`))
await db.exec(poMigration)
await db.exec(poMigration)
console.log(`✓ ${PO_NAME} applied (twice)`)

// ---- Fixtures ----------------------------------------------------------------------------------------------------------------------------------
let n = 0
const product = async () => {
  const id = await as('op', `insert into public.products (company_id, sku, product_name, product_type, default_source_type, base_unit, status, standard_cost, selling_price,
    gst_rate, hsn_code) values ($1, $2, $3, 'FINISHED_GOOD', 'IN_HOUSE', 'PCS', 'ACTIVE', 10, 100, 18, '6910') returning id`, [A, `EXP-${++n}`, `Expiry basin ${n}`])
  await db.exec('reset role')
  await db.query(`select private.post_movement($1, 'OPENING_STOCK', private.ensure_batch($1, $2, 'IN_HOUSE', null, null, null, 10, 'OPENING', null, $3, private.production_v2_default_location($3), false),
    private.production_v2_default_location($3), 1000, 10, 'OPENING', 'OPEN-EXP', null, 'Opening stock', null, now(), 'OPENING', null)`, [A, id, W1])
  return id
}
const P = await product()
const saveSo = (header, lines, soId = null, user = 'op') => request(user, `select public.sales_order_v2_save($1, $2::jsonb, $3::jsonb, gen_random_uuid())`,
  [soId, JSON.stringify({ customer_id: CUS, ...header }), JSON.stringify(lines)])
const newSo = async (qty, header = {}) => {
  const r = await saveSo(header, [{ product_id: P, quantity: qty }])
  if (r.error) throw new Error(r.error)
  return r.value.sales_order_id
}
const so = async (id) => (await rows(`select * from public.sales_orders where id = $1`, [id]))[0]
const line = async (id) => (await rows(`select * from public.sales_order_lines where sales_order_id = $1 order by line_no limit 1`, [id]))[0]
const editLines = async (id) => { const l = await line(id); return [{ line_id: l.id, product_id: l.product_id, quantity: Number(l.quantity_ordered) - Number(l.quantity_cancelled) }] }
const reserved = (id) => val(`select coalesce(sum(r.quantity - r.fulfilled_quantity - r.released_quantity), 0)::numeric from public.stock_reservations r
  join public.sales_order_lines l on l.id = r.reference_id where l.sales_order_id = $1 and r.reservation_status in ('ACTIVE', 'PARTIALLY_FULFILLED')`, [id])
const onHand = () => val(`select coalesce(sum(on_hand), 0)::numeric from public.inventory_balances where product_id = $1`, [P])
const txCount = () => val(`select count(*)::int from public.inventory_transactions where company_id = $1`, [A])
const events = (id, type) => val(`select count(*)::int from public.sales_order_events where sales_order_id = $1 and event_type = $2`, [id, type])
const notes = (id, type) => val(`select count(*)::int from public.notifications where related_entity_id = $1 and notification_type = $2`, [id, type])
const dispatch = (id, qty, user = 'op') => line(id).then((l) => request(user, `select public.sales_order_v2_dispatch($1, $2::jsonb, '{}'::jsonb, gen_random_uuid())`,
  [id, JSON.stringify([{ line_id: l.id, quantity: qty }])]))
// Sets dates directly (an order created days ago), bypassing the save validation only in the test.
const backdate = (id, orderDate, expiry) => rows(`update public.sales_orders set order_date = $2::date, expiry_date = $3::date where id = $1`, [id, orderDate, expiry])
const run = (now = null) => val(`select private.so_expiry_process(coalesce($1::timestamptz, now()))`, [now])

// ---- Expiry date on the order ------------------------------------------------------------------------------------------------------------------------
console.log('\nExpiry date on create and edit')
const S0 = await newSo(5)
ok('create without an expiry date: none stored (never expires)', (await so(S0)).expiry_date === null)
const r1 = await saveSo({ expiry_date: addDays(today, 10) }, [{ product_id: P, quantity: 5 }])
const S1 = r1.value?.sales_order_id
ok('create with a valid expiry date: stored', !r1.error && (await val(`select expiry_date::text from public.sales_orders where id = $1`, [S1])) === addDays(today, 10), r1.error)
const r2 = await saveSo({ order_date: today, expiry_date: addDays(today, -1) }, [{ product_id: P, quantity: 5 }])
ok('create with an expiry date before the order date: rejected', /expiry date cannot be before the order date/i.test(r2.error ?? ''), r2)
const r2b = await saveSo({ expiry_date: 'next week' }, [{ product_id: P, quantity: 5 }])
ok('an invalid date is rejected', /valid expiry date/i.test(r2b.error ?? ''), r2b)
const chk = await rows(`update public.sales_orders set expiry_date = order_date - 1 where id = $1`, [S0]).then(() => null, (e) => e.message)
ok('table check: an expiry before the order date cannot be stored at all', /sales_orders_expiry_check/.test(chk ?? ''), chk)
const ed = await saveSo({ expiry_date: addDays(today, 20) }, await editLines(S1), S1)
const ev = await rows(`select details from public.sales_order_events where sales_order_id = $1 and event_type = 'EDITED' order by created_at desc limit 1`, [S1])
ok('update the expiry date: stored and recorded in the order history and audit log (old → new)', !ed.error
  && (await val(`select expiry_date::text from public.sales_orders where id = $1`, [S1])) === addDays(today, 20)
  && ev[0]?.details?.changes?.some((c) => c.field === 'expiry date' && c.old === addDays(today, 10) && c.new === addDays(today, 20))
  && (await val(`select count(*)::int from public.audit_logs where action = 'sales_order.edited' and resource_id = $1 and metadata::text like '%expiry date%'`, [S1])) === 1, ed.error ?? ev)
const keep = await saveSo({ internal_notes: 'x' }, await editLines(S1), S1)
ok('an edit without the expiry key keeps the expiry date', !keep.error && (await val(`select expiry_date::text from public.sales_orders where id = $1`, [S1])) === addDays(today, 20), keep.error)
const clr = await saveSo({ expiry_date: '' }, await editLines(S1), S1)
ok('clearing the expiry date: no expiry', !clr.error && (await so(S1)).expiry_date === null, clr.error)
const po1 = await saveSo({ customer_po_expiry_date: addDays(today, 4) }, await editLines(S1), S1)
const evPo = await rows(`select details from public.sales_order_events where sales_order_id = $1 and event_type = 'EDITED' order by created_at desc limit 1`, [S1])
ok('customer PO expiry date: stored separately from the sales order expiry, recorded in the order history', !po1.error
  && (await val(`select customer_po_expiry_date::text from public.sales_orders where id = $1`, [S1])) === addDays(today, 4) && (await so(S1)).expiry_date === null
  && evPo[0]?.details?.changes?.some((c) => c.field === 'customer PO expiry date' && c.new === addDays(today, 4)), po1.error ?? evPo)
const poBad = await saveSo({ customer_po_expiry_date: 'soon' }, await editLines(S1), S1)
ok('…an invalid customer PO expiry date is rejected', /valid customer po expiry date/i.test(poBad.error ?? ''), poBad)
const poNew = await saveSo({ customer_po_expiry_date: addDays(today, 9) }, [{ product_id: P, quantity: 1 }])
ok('…set when creating an order', !poNew.error && (await val(`select customer_po_expiry_date::text from public.sales_orders where id = $1`, [poNew.value.sales_order_id])) === addDays(today, 9), poNew.error)
const keepPo = await saveSo({ internal_notes: 'y' }, await editLines(S1), S1)
ok('…kept by an edit that does not send it; cleared with an empty value', !keepPo.error && (await val(`select customer_po_expiry_date::text from public.sales_orders where id = $1`, [S1])) === addDays(today, 4)
  && !(await saveSo({ customer_po_expiry_date: '' }, await editLines(S1), S1)).error && (await so(S1)).customer_po_expiry_date === null)
const ro = await (async () => {
  const role = await val(`select r.code from public.roles r where exists (select 1 from public.role_permissions rp join public.permissions p on p.id = rp.permission_id where rp.role_id = r.id and p.code = 'sales_orders.read')
    and not exists (select 1 from public.role_permissions rp join public.permissions p on p.id = rp.permission_id where rp.role_id = r.id and p.code in ('sales_orders.update', 'sales_orders.create')) order by r.code limit 1`)
  if (!role) return null
  await db.exec(`reset role;
    insert into rls_test.ids (key, id) values ('exp_ro', 'e7e5c800-0000-4000-8000-0000000000f1');
    insert into auth.users (id, email) values ('e7e5c800-0000-4000-8000-0000000000f1', 'exp_ro@e7.example.invalid');
    update public.profiles set company_id = rls_test.id('company_a'), is_active = true, full_name = 'exp_ro' where id = 'e7e5c800-0000-4000-8000-0000000000f1';
    insert into public.user_roles (user_id, company_id, role_id) values ('e7e5c800-0000-4000-8000-0000000000f1', rls_test.id('company_a'), (select id from public.roles where code = '${role}'))`)
  return role
})()
if (ro) {
  const un = await saveSo({ expiry_date: addDays(today, 30) }, await editLines(S1), S1, 'exp_ro')
  ok(`unauthorised: a ${ro} user (no sales_orders.update) cannot change the expiry date`, Boolean(un.error) && (await so(S1)).expiry_date === null, un)
  ok('…but can read the expired-orders overview', !(await request('exp_ro', `select public.sales_order_expiry_overview()`)).error)
}
ok('anonymous callers cannot read the overview', Boolean((await request(null, `select public.sales_order_expiry_overview()`)).error))
ok('the scheduler function is not callable by app users', /permission denied/i.test((await request('op', `select private.so_expiry_process()`)).error ?? ''))
ok('…nor the shared cancellation core', /permission denied/i.test((await request('op', `select private.so_cancel_apply($1, $2, 'x', 'AUTO_EXPIRY')`, [A, S0])).error ?? ''))

// ---- Reminders and the IST midnight boundary ---------------------------------------------------------------------------------------------------
console.log('\nReminders and the midnight boundary (Asia/Kolkata)')
const R7 = await newSo(3, { expiry_date: addDays(today, 7) })
const R3 = await newSo(3, { expiry_date: addDays(today, 3) })
const RT = await newSo(3, { expiry_date: today })
const first = await run(ist(today, '10:00:00'))
ok('reminders: 7 days, 3 days and expiring today notified', (await notes(R7, 'SALES_ORDER_EXPIRING')) >= 1 && (await notes(R3, 'SALES_ORDER_EXPIRING')) >= 1
  && (await notes(RT, 'SALES_ORDER_EXPIRING')) >= 1, first)
ok('reminder text: "expires today" / "in 7 days"', (await val(`select title from public.notifications where related_entity_id = $1 limit 1`, [RT])).endsWith('expires today')
  && (await val(`select title from public.notifications where related_entity_id = $1 limit 1`, [R7])).endsWith('in 7 days'))
const nBefore = await val(`select count(*)::int from public.notifications`)
await run(ist(today, '10:15:00'))
ok('reminders are de-duplicated: a second run notifies nobody again', (await val(`select count(*)::int from public.notifications`)) === nBefore)
await run(ist(today, '23:59:59'))
ok('expiring today: still valid at 23:59:59 IST (not cancelled)', (await so(RT)).order_status !== 'CANCELLED')
const RTreserved = Number(await reserved(RT))
await run(ist(addDays(today, 1), '00:00:01'))
ok('…cancelled from 00:00:01 IST the next day', (await so(RT)).order_status === 'CANCELLED' && (await so(RT)).cancellation_source === 'AUTO_EXPIRY', await so(RT))
ok('…and the orders expiring in 3 and 7 days are untouched', (await so(R3)).order_status !== 'CANCELLED' && (await so(R7)).order_status !== 'CANCELLED')
ok('…its reservations were released', RTreserved === 3 && Number(await reserved(RT)) === 0, RTreserved)

// ---- Automatic cancellation ------------------------------------------------------------------------------------------------------------------------
console.log('\nAutomatic cancellation')
const yesterday = addDays(today, -1)
const U = await newSo(10)
await backdate(U, addDays(today, -5), yesterday)
const hand0 = await onHand()
const tx0 = await txCount()
const resU = Number(await reserved(U))
const runU = await run()
const u = await so(U)
const ul = await line(U)
ok('unfulfilled expired order: cancelled', u.order_status === 'CANCELLED' && Number(ul.quantity_cancelled) === 10, runU)
ok('cancellation record: reason, source AUTO_EXPIRY, actor System (no user), time', u.cancel_reason === 'Sales Order Expired – Automatically Cancelled by System'
  && u.cancellation_source === 'AUTO_EXPIRY' && u.cancelled_by === null && u.cancelled_at !== null)
ok('reservations released through the existing cancellation (10 → 0); no stock movement, physical stock unchanged',
  resU === 10 && Number(await reserved(U)) === 0 && Number(await onHand()) === Number(hand0) && (await txCount()) === tx0, { resU, hand0 })
const cev = (await rows(`select * from public.sales_order_events where sales_order_id = $1 and event_type = 'CANCELLED'`, [U]))[0]
const l0 = cev?.details?.lines?.[0]
ok('CANCELLED event: source, System, expiry date, customer, order date, lines (ordered / dispatched / previously cancelled / cancelled now / released)',
  cev?.actor_user_id === null && cev.details.source === 'AUTO_EXPIRY' && cev.details.actor === 'SYSTEM' && cev.details.expiry_date === yesterday
  && cev.details.order_date === addDays(today, -5) && Boolean(cev.details.customer_name) && cev.details.result === 'SUCCESS'
  && Number(l0?.ordered) === 10 && Number(l0?.dispatched) === 0 && Number(l0?.previously_cancelled) === 0 && Number(l0?.cancelled_now) === 10
  && Number(l0?.reserved_released) === 10 && Number(cev.details.released_quantity) === 10, cev)
ok('audit log: sales_order.cancelled with the same details', (await val(`select count(*)::int from public.audit_logs where action = 'sales_order.cancelled' and resource_id = $1
  and metadata ->> 'source' = 'AUTO_EXPIRY' and metadata ->> 'from_status' is not null and metadata ->> 'to_status' = 'CANCELLED'`, [U])) === 1)
ok('notification: automatic cancellation', (await notes(U, 'SALES_ORDER_AUTO_CANCELLED')) >= 1)

const PD = await newSo(1000)
const d1 = await dispatch(PD, 600)
await backdate(PD, addDays(today, -5), yesterday)
const handPD = await onHand()
await run()
const pd = await so(PD)
const pdl = await line(PD)
ok('partially dispatched (1000 ordered, 600 dispatched): only the remaining 400 cancelled', !d1.error && pd.order_status === 'CANCELLED'
  && Number(pdl.quantity_dispatched) === 600 && Number(pdl.quantity_cancelled) === 400, d1.error ?? pdl)
ok('…the dispatch is not reversed and stock is unchanged by the cancellation', Number(await onHand()) === Number(handPD)
  && (await val(`select count(*)::int from public.fulfilments where sales_order_id = $1 and fulfilment_status = 'DISPATCHED'`, [PD])) === 1)

const FD = await newSo(4)
const d2 = await dispatch(FD, 4)
await backdate(FD, addDays(today, -5), yesterday)
const fdBefore = await so(FD)
await run()
ok('fully dispatched order: not touched', !d2.error && (await so(FD)).order_status === fdBefore.order_status && (await so(FD)).cancellation_source === null
  && (await events(FD, 'CANCELLED')) === 0, d2.error ?? fdBefore.order_status)

// ---- Review instead of cancellation --------------------------------------------------------------------------------------------------------------
console.log('\nOrders that need review')
const PK = await newSo(5)
const pick = await request('op', `select public.fulfilment_create($1, $2, null, null, null, gen_random_uuid())`, [PK, W1])
await backdate(PK, addDays(today, -5), yesterday)
const runPK = await run()
const pk = await so(PK)
ok('pick list in progress: not cancelled, flagged "requires review" with the reason', !pick.error && pk.order_status !== 'CANCELLED'
  && /Picking \/ packing in progress/.test(pk.expiry_review_reason ?? '') && pk.expiry_review_at !== null && runPK.review >= 1, pick.error ?? pk)
ok('…the pick list is left alone', (await val(`select fulfilment_status from public.fulfilments where sales_order_id = $1`, [PK])) !== 'CANCELLED')
ok('…review event and notification', (await events(PK, 'EXPIRY_REVIEW')) === 1 && (await notes(PK, 'SALES_ORDER_EXPIRY_REVIEW')) >= 1)
const nPK = await notes(PK, 'SALES_ORDER_EXPIRY_REVIEW')
await run()
ok('…a repeated run does not log or notify again', (await events(PK, 'EXPIRY_REVIEW')) === 1 && (await notes(PK, 'SALES_ORDER_EXPIRY_REVIEW')) === nPK)
await rows(`update public.fulfilments set fulfilment_status = 'CANCELLED' where sales_order_id = $1`, [PK])
await run()
ok('once the pick list is cancelled the next run cancels the order and clears the review flag', (await so(PK)).order_status === 'CANCELLED'
  && (await so(PK)).expiry_review_reason === null)

const IV = await newSo(5)
const lIV = await line(IV)
const inv = await request('op', `select public.sales_invoice_v2_save(null, $1::jsonb, $2::jsonb, null, gen_random_uuid())`,
  [JSON.stringify({ sales_order_id: IV }), JSON.stringify([{ product_id: P, sales_order_line_id: lIV.id, quantity: 5 }])])
await backdate(IV, addDays(today, -5), yesterday)
await run()
const iv = await so(IV)
ok('invoiced but not dispatched: not cancelled; flagged for review (invoices are never reversed)', !inv.error && iv.order_status !== 'CANCELLED'
  && /Invoiced but not dispatched/.test(iv.expiry_review_reason ?? '')
  && (await val(`select status from public.sales_invoices where id = $1`, [inv.value?.invoice_id])) === 'DRAFT', inv.error ?? iv.expiry_review_reason)

// ---- Dispatch blocked, extension, no reopening -----------------------------------------------------------------------------------------------
console.log('\nExpired orders: dispatch blocked, extension, no reopening')
const DX = await newSo(5)
await backdate(DX, addDays(today, -5), yesterday)
const dx = await dispatch(DX, 2)
ok('dispatch against an expired order (before the scheduler ran) is refused', /expired on/i.test(dx.error ?? '') && Number((await line(DX)).quantity_dispatched) === 0, dx)
const px = await request('op', `select public.fulfilment_create($1, $2, null, null, null, gen_random_uuid())`, [DX, W1])
ok('…and so is a new pick list', /expired on/i.test(px.error ?? ''), px)
const ext = await saveSo({ expiry_date: addDays(today, 5) }, await editLines(DX), DX)
ok('an authorised user extends the expiry date', !ext.error && (await val(`select expiry_date::text from public.sales_orders where id = $1`, [DX])) === addDays(today, 5), ext.error)
const dx2 = await dispatch(DX, 2)
ok('…after which dispatch works again', !dx2.error && Number((await line(DX)).quantity_dispatched) === 2, dx2.error)
await run()
ok('…and the scheduler leaves it alone', (await so(DX)).order_status !== 'CANCELLED')
const ivExt = await saveSo({ expiry_date: addDays(today, 5) }, await editLines(IV), IV)
ok('extending the expiry date clears the "requires review" flag', !ivExt.error && (await so(IV)).expiry_review_reason === null, ivExt.error)
const reopen = await saveSo({ expiry_date: addDays(today, 30) }, await editLines(U), U)
ok('changing the expiry date of a cancelled order is refused (never reopened)', Boolean(reopen.error) && (await so(U)).order_status === 'CANCELLED'
  && (await val(`select expiry_date::text from public.sales_orders where id = $1`, [U])) === yesterday, reopen)

// ---- Customer PO expiry never cancels ------------------------------------------------------------------------------------------------
console.log('\nCustomer PO expiry (information only)')
const POX = await newSo(3)
await rows(`update public.sales_orders set customer_po_expiry_date = $2::date where id = $1`, [POX, addDays(today, -10)])
await run()
ok('an order whose customer PO expired (and no sales order expiry) is not cancelled and dispatch is not blocked', (await so(POX)).order_status !== 'CANCELLED'
  && !(await dispatch(POX, 1)).error)

// ---- Failure, retry, idempotency ---------------------------------------------------------------------------------------------------------------
console.log('\nFailure, retry and repeated runs')
const FX = await newSo(6)
await backdate(FX, addDays(today, -5), yesterday)
await db.exec(`reset role;
  create function public.exp_fail() returns trigger language plpgsql as $f$ begin
    if new.id = '${FX}' and new.cancellation_source = 'AUTO_EXPIRY' then raise exception 'simulated failure'; end if; return new; end $f$;
  create trigger exp_fail before update on public.sales_orders for each row execute function public.exp_fail();`)
const resFX = Number(await reserved(FX))
const rf = await run()
const fx = await so(FX)
ok('a failure: counted, the order unchanged (reservations kept, nothing cancelled), the error recorded', rf.failed === 1 && fx.order_status !== 'CANCELLED'
  && Number((await line(FX)).quantity_cancelled) === 0 && Number(await reserved(FX)) === resFX && /simulated failure/.test(fx.expiry_last_error ?? ''), { rf, fx })
ok('…audit: sales_order.expiry_cancel_failed', (await val(`select count(*)::int from public.audit_logs where action = 'sales_order.expiry_cancel_failed' and resource_id = $1`, [FX])) === 1)
await db.exec(`reset role; drop trigger exp_fail on public.sales_orders; drop function public.exp_fail();`)
await run()
ok('…retried safely on the next run: cancelled, error cleared', (await so(FX)).order_status === 'CANCELLED' && (await so(FX)).expiry_last_error === null)
const counts = async () => val(`select (select count(*) from public.sales_order_events)::text || '/' || (select count(*) from public.notifications)::text || '/' || (select count(*) from public.audit_logs)::text
  || '/' || (select count(*) from public.inventory_transactions)::text`)
const c1 = await counts()
const rr = await run()
const rr2 = await run()
ok('repeated runs: nothing cancelled, logged or notified twice (only the still-blocked IV is reviewed)', rr.cancelled === 0 && rr2.cancelled === 0 && (await counts()) === c1, { rr, c1 })
ok('every cancelled order has exactly one CANCELLED event', (await val(`select count(*)::int from (select sales_order_id from public.sales_order_events where event_type = 'CANCELLED'
  group by sales_order_id having count(*) > 1) x`)) === 0)
ok('production and purchase orders are never cancelled by the scheduler', (await val(`select count(*)::int from public.production_orders where status = 'CANCELLED'`)) === 0
  && (await val(`select count(*)::int from public.purchase_orders where status = 'CANCELLED'`)) === 0)
ok('the scheduler records its runs', (await val(`select count(*)::int from private.so_expiry_runs where finished_at is not null`)) >= 8)

// ---- Manual cancellation, overview, isolation ------------------------------------------------------------------------------------------------
console.log('\nManual cancellation and the Order Cancellation screen')
const M = await newSo(3)
const mc = await request('op', `select public.sales_order_v2_cancel($1, 'Customer withdrew', gen_random_uuid())`, [M])
ok('manual cancellation unchanged: same result keys, source MANUAL, user recorded', !mc.error && mc.value.status === 'CANCELLED' && 'released_quantity' in mc.value
  && 'materials_released' in mc.value && (await so(M)).cancellation_source === 'MANUAL' && (await so(M)).cancelled_by !== null
  && (await val(`select details ? 'source' from public.sales_order_events where sales_order_id = $1 and event_type = 'CANCELLED'`, [M])) === false, mc)
const mc2 = await request('op', `select public.sales_order_cancel($1, 'again', gen_random_uuid())`, [M])
ok('…a cancelled order cannot be cancelled twice', /cancelled sales order cannot be cancelled/i.test(mc2.error ?? ''), mc2)
const ov = await as('op', `select public.sales_order_expiry_overview()`)
const kinds = Object.fromEntries((ov.orders ?? []).map((o) => [o.id, o.kind]))
ok('overview: auto-cancelled and review orders listed; manual cancellations and active orders not', kinds[U] === 'AUTO_CANCELLED' && kinds[PD] === 'AUTO_CANCELLED'
  && kinds[M] === undefined && kinds[R7] === undefined && kinds[S1] === undefined && ov.scheduler.available === false && ov.scheduler.last_run?.finished_at, ov)
const BS = await (async () => {
  await db.exec('reset role')
  const cb = (await db.query(`insert into public.customers (company_id, customer_code, customer_name, status) values (rls_test.id('company_b'), 'EXP-B', 'B buyer', 'ACTIVE') returning id`)).rows[0].id
  const pb = (await db.query(`insert into public.products (company_id, sku, product_name, product_type, default_source_type, base_unit, status, selling_price, gst_rate, hsn_code)
    values (rls_test.id('company_b'), 'EXP-B1', 'B basin', 'FINISHED_GOOD', 'IN_HOUSE', 'PCS', 'ACTIVE', 50, 18, '6910') returning id`)).rows[0].id
  const r = await request('b_op', `select public.sales_order_v2_save(null, $1::jsonb, $2::jsonb, gen_random_uuid())`, [JSON.stringify({ customer_id: cb }), JSON.stringify([{ product_id: pb, quantity: 2 }])])
  return r.value?.sales_order_id ?? r.error
})()
await backdate(BS, addDays(today, -5), addDays(today, -2))
await db.exec(`reset role; create function public.exp_fail_b() returns trigger language plpgsql as $f$ begin
    if new.id = '${BS}' and new.cancellation_source = 'AUTO_EXPIRY' then raise exception 'hold'; end if; return new; end $f$;
  create trigger exp_fail_b before update on public.sales_orders for each row execute function public.exp_fail_b();`)
await run()
const ovA = await as('op', `select public.sales_order_expiry_overview()`)
const ovB = await as('b_op', `select public.sales_order_expiry_overview()`)
ok('company isolation: company A does not see company B\'s expired order, company B does', !(ovA.orders ?? []).some((o) => o.id === BS)
  && (ovB.orders ?? []).some((o) => o.id === BS) && !(ovB.orders ?? []).some((o) => o.id === U), BS)
const crossEdit = await saveSo({ expiry_date: addDays(today, 9) }, await editLines(BS), BS)
ok('…and company A cannot change company B\'s expiry date', Boolean(crossEdit.error), crossEdit)
await db.exec(`reset role; drop trigger exp_fail_b on public.sales_orders; drop function public.exp_fail_b();`)
const lst = await as('op', `select count(*)::int from public.sales_order_list where expiry_date is not null`)
ok('the order list view shows the expiry columns (RLS: own company only)', lst >= 5 && (await as('op', `select count(*)::int from public.sales_order_list where id = $1`, [BS])) === 0)

// ---- Rollback ------------------------------------------------------------------------------------------------------------------------------------
await db.close()
const db2 = new PGlite()
await db2.exec(await read(path.join(root, 'supabase', 'tests', 'local_supabase_shim.sql')))
for (const f of files.filter((x) => x < `${NAME}.sql`)) await db2.exec(await read(path.join(migDir, f)))
const srcs = async () => (await db2.query(`select string_agg(proname || ':' || md5(replace(prosrc, chr(13), '')), ',' order by proname) as s from pg_proc
  where proname in ('sales_order_cancel', 'sales_order_v2_save', 'sales_order_v2_cancel', 'sales_order_v2_dispatch')`)).rows[0].s
const cols = async () => (await db2.query(`select string_agg(column_name, ',' order by ordinal_position) as s from information_schema.columns where table_name = 'sales_order_list'`)).rows[0].s
const original = await srcs()
const originalCols = await cols()
await db2.exec(migration)
const changed = await srcs()
const changedCols = await cols()
await db2.exec(await read(path.join(root, 'supabase', 'rollback', `${NAME}_down.sql`)))
ok('rollback restores the functions and the list view exactly; no expiry objects left', original !== changed && (await srcs()) === original && (await cols()) === originalCols
  && (await db2.query(`select count(*)::int as n from pg_proc where proname like 'so_expiry%' or proname in ('so_cancel_apply', 'so_outstanding', 'sales_order_expiry_overview')`)).rows[0].n === 0)
await db2.exec(migration)
ok('re-apply after rollback', (await srcs()) === changed && (await cols()) === changedCols && changedCols.includes('expiry_date'))
const saveSrc = async () => (await db2.query(`select md5(replace(prosrc, chr(13), '')) as s from pg_proc where proname = 'sales_order_v2_save'`)).rows[0].s
const before091700 = await saveSrc()
await db2.exec(poMigration)
const with091700 = await saveSrc()
const poCols = await cols()
await db2.exec(await read(path.join(root, 'supabase', 'rollback', `${PO_NAME}_down.sql`)))
ok('customer PO expiry rollback: the order save of 20261231091600 restored exactly, the column removed, the list view as before', before091700 !== with091700
  && (await saveSrc()) === before091700 && poCols.includes('customer_po_expiry_date') && !(await cols()).includes('customer_po_expiry_date') && (await cols()) === changedCols)
await db2.exec(poMigration)
ok('…and re-applied', (await saveSrc()) === with091700 && (await cols()) === poCols)
await db2.close()

console.log(`\n${failed === 0 ? '✓' : '✗'} Sales order expiry check: ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
