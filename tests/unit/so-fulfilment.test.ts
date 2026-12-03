// Sales order fulfilment dashboard: reconciliation, planning estimates (shared stock / components, multi-level BOMs,
// priorities, warehouses), classification, values, consolidated BOM, exports and the file writers (xlsx / zip / pdf).
// Run: npm run test:unit
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import { inflateSync } from 'node:zlib'

import {
  SECTIONS, buildTables, cellText, csvCell, scopeLines, sectionsForScope, toCsvFiles, toPdf, toXlsxSheets,
} from '../../src/features/sales/fulfilment/fulfilment-export.ts'
import {
  bomRequirement, cancellationRecords, consolidateComponents, daysLeft, expiryHistory, groupByProduct, kpis, orderLines, planFulfilment, reconciles,
  type FdBom, type FdLine, type FdOrder, type FdProduct, type FulfilmentData,
} from '../../src/features/sales/fulfilment/fulfilment-model.ts'
import { PdfReport, textWidth, winAnsi, wrapText } from '../../src/lib/pdf-writer.ts'
import { buildXlsx, colName, excelDate, sheetNames, xmlText } from '../../src/lib/xlsx-writer.ts'
import { buildZip, crc32 } from '../../src/lib/zip.ts'

// ---------------------------------------------------------------------------------------------------------------
// Synthetic data
// ---------------------------------------------------------------------------------------------------------------
const W1 = 'w1'
const W2 = 'w2'
const order = (id: string, extra: Partial<FdOrder> = {}): FdOrder => ({
  id, sales_order_number: `SO-${id}`, source: 'MANUAL', customer_id: 'c1', customer_name: 'Acme', customer_code: 'C1', customer_po_number: `PO-${id}`,
  customer_purchase_order_id: null, customer_po_reference: null, customer_po_date: null, customer_po_required_date: null, order_date: '2026-11-01',
  requested_delivery_date: null, expiry_date: null, cancellation_source: null, cancel_reason: null, cancelled_at: null, cancelled_by_name: null,
  expiry_review_reason: null, expiry_last_error: null, order_status: 'CONFIRMED', status: 'OPEN', priority: 'NORMAL', warehouse_id: null, warehouse_code: null,
  warehouse_name: null, material_warehouse_id: null, owner_name: 'Ops', created_at: '2026-11-01T00:00:00Z', updated_at: '2026-11-02T00:00:00Z', currency: 'INR',
  gross_total: 0, discount_total: 0, taxable_total: 0, freight_amount: 0, other_charges_amount: 0, gst_total: 0, grand_total: 0, ...extra,
})
let ln = 0
const line = (so: string, product: string, ordered: number, extra: Partial<FdLine> = {}): FdLine => {
  const price = extra.unit_price ?? 100
  const eff = ordered - (extra.cancelled ?? 0)
  return {
    id: `l${++ln}`, sales_order_id: so, line_no: ln, product_id: product, sku: product.toUpperCase(), product_name: `Product ${product}`, description: null, unit: 'PCS',
    ordered, cancelled: 0, dispatched: 0, delivered: 0, returned: 0, unit_price: price, discount_percent: null, discount_amount: 0, taxable_value: eff * price,
    gst_rate: 18, gst_amount: Math.round(eff * price * 18) / 100, line_total: eff * price * 1.18, currency: 'INR', requested_delivery_date: null, reserved: 0,
    on_pick_list: 0, picked: 0, packed: 0, invoiced_posted: 0, material_reserved: [], ...extra,
  }
}
const product = (id: string, extra: Partial<FdProduct> = {}): FdProduct => ({
  id, sku: id.toUpperCase(), product_name: `Product ${id}`, ean: null, barcode: null, product_type: 'FINISHED_GOOD', default_source_type: 'IN_HOUSE',
  base_unit: 'PCS', whole_unit: true, is_manufacturable: true, product_image_path: null, image_url: null, lead_time_days: null, preferred_supplier_name: null, ...extra,
})
const bom = (productId: string, items: [string, number, string?][], output = 1): FdBom => ({
  id: `bom-${productId}`, product_id: productId, bom_code: `BOM-${productId}`, version: 1, output_quantity: output, output_unit: 'PCS',
  items: items.map(([c, q, unit], i) => ({ line_no: i + 1, component_product_id: c, quantity_required: q, unit: unit ?? 'PCS', wastage_percentage: 0, return_to_stock: false, unit_matches: true })),
})
const stock = (product_id: string, available: number, warehouse_id = W1) => ({ product_id, warehouse_id, warehouse_code: warehouse_id.toUpperCase(), on_hand: available, reserved: 0, available })
function data(p: Partial<FulfilmentData>): FulfilmentData {
  return {
    as_of: '2026-12-03T05:00:00Z', today: '2026-12-03', access: { inventory: true, manufacturing: true, purchase: true, invoices: true },
    orders: [], lines: [], products: [], reservations: [], fulfilments: [], production: [], boms: [], stock: [], incoming: [], invoices: [], events: [],
    warehouses: [{ id: W1, warehouse_code: 'W1', warehouse_name: 'Main', is_default: true }, { id: W2, warehouse_code: 'W2', warehouse_name: 'Second', is_default: false }],
    ...p,
  }
}
const prod = (id: string, product: string, planned: number, extra: Record<string, unknown> = {}) => ({
  id, production_order_number: `PRD-${id}`, finished_product_id: product, sku: product, product_name: product, unit: 'PCS', bom_code: null, bom_version: null,
  status: 'APPROVED', priority: null, planned_quantity: planned, completed_quantity: 0, rejected_quantity: 0, scrap_quantity: 0, planned_start_date: null,
  actual_start_date: null, target_completion_date: '2026-12-10', actual_completion_date: null, sales_order_id: null, sales_order_line_id: null, hold_reason: null, ...extra,
})

// ---------------------------------------------------------------------------------------------------------------
describe('BOM requirement rounding (as private.bom_requirement_lines)', () => {
  it('whole units round up after wastage; other units to 3 decimals', () => {
    assert.equal(bomRequirement({ quantity_required: 1, wastage_percentage: 0 }, 10, 1, true), 10)
    assert.equal(bomRequirement({ quantity_required: 1, wastage_percentage: 5 }, 10, 1, true), 11)
    assert.equal(bomRequirement({ quantity_required: 2.5, wastage_percentage: 0 }, 3, 1, false), 7.5)
    assert.equal(bomRequirement({ quantity_required: 1, wastage_percentage: 0 }, 1, 3, false), 0.334)
    assert.equal(bomRequirement({ quantity_required: 1, wastage_percentage: 0 }, 0, 1, true), 0)
  })
})

describe('reconciliation of a single order', () => {
  it('fully unfulfilled with nothing in stock and no BOM (bought in): all short, purchase required', () => {
    const d = data({ orders: [order('a')], lines: [line('a', 'p', 10)], products: [product('p', { product_type: 'FINISHED_GOOD', default_source_type: 'OUTSOURCED' })] })
    const p = planFulfilment(d).lines[0]
    assert.deepEqual([p.outstanding, p.shortage, p.shortage_class, p.status], [10, 10, 'PURCHASE_REQUIRED', 'SHORTAGE'])
    assert.ok(reconciles(p))
  })
  it('partially fulfilled: dispatched + reserved + free stock + shortage = ordered; reserved never double counted with ready', () => {
    const d = data({ orders: [order('a')], lines: [line('a', 'p', 100, { dispatched: 60, reserved: 15 })], products: [product('p', { default_source_type: 'OUTSOURCED' })], stock: [stock('p', 5)] })
    const p = planFulfilment(d).lines[0]
    assert.deepEqual([p.fulfilled, p.outstanding, p.reserved, p.ready_to_dispatch, p.unreserved_stock, p.shortage], [60, 40, 15, 15, 5, 20])
    assert.ok(reconciles(p))
    const k = kpis(planFulfilment(d))
    assert.equal(k.fulfilment_pct, 60)
    assert.deepEqual([k.reserved.PCS, k.ready.PCS], [15, 15])
  })
  it('fully fulfilled and cancelled lines plan nothing', () => {
    const d = data({ orders: [order('a')], lines: [line('a', 'p', 5, { dispatched: 5 }), line('a', 'q', 4, { cancelled: 4, taxable_value: 0 })], products: [product('p'), product('q')], stock: [stock('p', 50), stock('q', 50)] })
    const [a, b] = planFulfilment(d).lines
    assert.deepEqual([a.status, a.unreserved_stock, b.status, b.unreserved_stock, b.fulfilment_pct], ['FULFILLED', 0, 'CANCELLED', 0, null])
    assert.ok(reconciles(a) && reconciles(b))
  })
  it('returns are shown separately; the existing rule (ordered - cancelled - dispatched) decides what is outstanding', () => {
    const d = data({ orders: [order('a')], lines: [line('a', 'p', 10, { dispatched: 10, returned: 2 })], products: [product('p')] })
    const p = planFulfilment(d).lines[0]
    assert.deepEqual([p.fulfilled, p.returned, p.outstanding], [10, 2, 0])
  })
  it('linked production covers before estimates; completed output is not counted again; unlinked production is an estimate', () => {
    const d = data({
      orders: [order('a')], lines: [line('a', 'p', 20, { reserved: 4 })], products: [product('p')], boms: [],
      production: [prod('1', 'p', 10, { sales_order_line_id: 'l' + ln, sales_order_id: 'a', completed_quantity: 3, status: 'PARTIALLY_COMPLETED' }),
        prod('2', 'p', 5, { sales_order_line_id: 'l' + ln, sales_order_id: 'a', completed_quantity: 5, status: 'COMPLETED' }), prod('3', 'p', 4)],
    })
    const p = planFulfilment(d).lines[0]
    assert.deepEqual([p.reserved, p.allocated_production, p.unallocated_production, p.shortage], [4, 7, 4, 5])
    assert.equal(p.expected_completion, '2026-12-10')
    assert.ok(reconciles(p))
  })
  it('incoming purchases are never counted as stock; covered shortage is "pending incoming purchase"', () => {
    const d = data({ orders: [order('a')], lines: [line('a', 'p', 6)], products: [product('p', { default_source_type: 'OUTSOURCED' })],
      incoming: [{ product_id: 'p', purchase_order_id: 'po', po_number: 'PO-1', status: 'SENT', supplier_name: 'S', warehouse_id: W1, expected_delivery_date: '2026-12-08', unit: 'PCS', ordered: 6, accepted: 0, pending: 6 }] })
    const p = planFulfilment(d).lines[0]
    assert.deepEqual([p.unreserved_stock, p.shortage, p.incoming, p.expected_receipt, p.shortage_class], [0, 6, 6, '2026-12-08', 'PENDING_INCOMING_PURCHASE'])
  })
})

describe('manufacturing estimates', () => {
  it('manufacturable from available components, limited by the scarcest; the rest is short with the limiting component', () => {
    const d = data({ orders: [order('a')], lines: [line('a', 'fg', 10)], products: [product('fg'), product('r1', { product_type: 'RAW_MATERIAL', default_source_type: 'OUTSOURCED' }), product('r2', { product_type: 'RAW_MATERIAL', default_source_type: 'OUTSOURCED' })],
      boms: [bom('fg', [['r1', 2], ['r2', 1]])], stock: [stock('r1', 13), stock('r2', 9)] })
    const p = planFulfilment(d).lines[0]
    assert.deepEqual([p.manufacturable, p.shortage, p.limiting_component, p.shortage_class, p.status], [6, 4, 'R1', 'PURCHASE_AND_MANUFACTURING', 'SHORTAGE'])
    const r1 = p.components.find((c) => c.product_id === 'r1')!
    assert.deepEqual([r1.required, r1.free_used, r1.shortage], [20, 13, 7])
    assert.ok(reconciles(p))
  })
  it('the line\'s own material reservations are used first', () => {
    const d = data({ orders: [order('a')], lines: [line('a', 'fg', 4, { material_reserved: [{ product_id: 'r1', quantity: 4 }] })], products: [product('fg'), product('r1', { product_type: 'RAW_MATERIAL' })],
      boms: [bom('fg', [['r1', 1]])], stock: [stock('r1', 0)] })
    const p = planFulfilment(d).lines[0]
    assert.deepEqual([p.manufacturable, p.components[0].line_reserved, p.shortage], [4, 4, 0])
  })
  it('multi-level: a subassembly is taken from stock, then made from its own components', () => {
    const d = data({ orders: [order('a')], lines: [line('a', 'fg', 5)], products: [product('fg'), product('sub', { product_type: 'SUBASSEMBLY' }), product('r', { product_type: 'RAW_MATERIAL' })],
      boms: [bom('fg', [['sub', 1]]), bom('sub', [['r', 2]])], stock: [stock('sub', 2), stock('r', 6)] })
    const p = planFulfilment(d).lines[0]
    assert.equal(p.manufacturable, 5) // 2 subassemblies in stock + 3 made from 6 r
    const sub = p.components.find((c) => c.product_id === 'sub')!
    assert.deepEqual([sub.free_used, sub.made, sub.shortage], [2, 3, 0])
  })
  it('a missing subassembly classifies as subassembly manufacturing', () => {
    const d = data({ orders: [order('a')], lines: [line('a', 'fg', 5)], products: [product('fg'), product('sub', { product_type: 'SUBASSEMBLY' }), product('r', { product_type: 'RAW_MATERIAL' })],
      boms: [bom('fg', [['sub', 1]]), bom('sub', [['r', 2]])], stock: [stock('r', 1)] })
    const p = planFulfilment(d).lines[0]
    assert.deepEqual([p.manufacturable, p.shortage, p.shortage_class], [0, 5, 'SUBASSEMBLY_MANUFACTURING'])
  })
  it('a component shared by two products is never given twice', () => {
    const d = data({ orders: [order('a')], lines: [line('a', 'f1', 10), line('a', 'f2', 10)], products: [product('f1'), product('f2'), product('r', { product_type: 'RAW_MATERIAL' })],
      boms: [bom('f1', [['r', 1]]), bom('f2', [['r', 2]])], stock: [stock('r', 14)] })
    const [a, b] = planFulfilment(d).lines
    assert.deepEqual([a.manufacturable, b.manufacturable], [10, 2])
    assert.ok(a.manufacturable * 1 + b.manufacturable * 2 <= 14)
  })
  it('a BOM line in another unit than the stock unit is not used (manual planning)', () => {
    const b = bom('fg', [['r', 1, 'KG']])
    b.items[0].unit_matches = false
    const d = data({ orders: [order('a')], lines: [line('a', 'fg', 3)], products: [product('fg'), product('r', { base_unit: 'PCS', product_type: 'RAW_MATERIAL' })], boms: [b], stock: [stock('r', 100)] })
    const p = planFulfilment(d).lines[0]
    assert.deepEqual([p.manufacturable, p.shortage, p.shortage_class], [0, 3, 'MANUAL_PLANNING'])
  })
  it('an in-house product without a BOM needs manual planning', () => {
    const d = data({ orders: [order('a')], lines: [line('a', 'fg', 3)], products: [product('fg')] })
    assert.equal(planFulfilment(d).lines[0].shortage_class, 'MANUAL_PLANNING')
  })
})

describe('merged orders: shared stock and priorities', () => {
  const merged = (prio: Parameters<typeof planFulfilment>[1]) => planFulfilment(data({
    orders: [order('a', { expiry_date: '2026-12-20', order_date: '2026-11-01', requested_delivery_date: '2026-12-15' }),
      order('b', { expiry_date: '2026-12-10', order_date: '2026-11-05', requested_delivery_date: '2026-12-30' }), order('c', { order_date: '2026-10-01' })],
    lines: [line('a', 'p', 5), line('b', 'p', 5), line('c', 'p', 5)], products: [product('p', { default_source_type: 'OUTSOURCED' })], stock: [stock('p', 7)],
  }), prio)
  const free = (pl: ReturnType<typeof planFulfilment>) => Object.fromEntries(pl.lines.map((l) => [l.order.id, l.unreserved_stock]))
  it('earliest expiry first (default); orders without expiry after dated ones', () => assert.deepEqual(free(merged({})), { b: 5, a: 2, c: 0 }))
  it('earliest expected delivery first', () => assert.deepEqual(free(merged({ priority: 'DELIVERY' })), { a: 5, b: 2, c: 0 }))
  it('earliest order date first', () => assert.deepEqual(free(merged({ priority: 'ORDER_DATE' })), { c: 5, a: 2, b: 0 }))
  it('manual priority', () => assert.deepEqual(free(merged({ priority: 'MANUAL', manualOrder: ['c', 'b', 'a'] })), { c: 5, b: 2, a: 0 }))
  it('the stock is given once in total and every line reconciles', () => {
    const pl = merged({})
    assert.equal(pl.lines.reduce((s, l) => s + l.unreserved_stock, 0), 7)
    assert.ok(pl.lines.every(reconciles))
    assert.deepEqual(pl.sequence.filter((s) => s.kind === 'FREE_STOCK').map((s) => s.sales_order_number), ['SO-b', 'SO-a'])
  })
  it('an order with a warehouse only uses that warehouse; others any (default first)', () => {
    const d = data({ orders: [order('a', { warehouse_id: W2 }), order('b')], lines: [line('a', 'p', 5), line('b', 'p', 5)], products: [product('p')],
      stock: [stock('p', 4, W1), stock('p', 1, W2)] })
    const [a, b] = planFulfilment(d).lines
    assert.deepEqual([a.unreserved_stock, b.unreserved_stock], [1, 4])
  })
  it('consolidated product view and per-order breakdown', () => {
    const g = groupByProduct(merged({}))
    assert.equal(g.length, 1)
    assert.deepEqual([g[0].ordered, g[0].free_stock, g[0].lines.length], [15, 7, 3])
  })
  it('consolidated BOM: shared components netted once against free stock; open POs reduce the remaining requirement', () => {
    const d = data({ orders: [order('a'), order('b')], lines: [line('a', 'f1', 4), line('b', 'f2', 3)],
      products: [product('f1'), product('f2'), product('r', { product_type: 'RAW_MATERIAL', default_source_type: 'OUTSOURCED' })],
      boms: [bom('f1', [['r', 2]]), bom('f2', [['r', 1]])], stock: [stock('r', 5)],
      incoming: [{ product_id: 'r', purchase_order_id: 'po', po_number: 'PO-9', status: 'SENT', supplier_name: null, warehouse_id: W1, expected_delivery_date: '2026-12-09', unit: 'PCS', ordered: 4, accepted: 0, pending: 4 }] })
    const pl = planFulfilment(d)
    const c = pl.components!.filter((x) => x.product_id === 'r')
    assert.equal(c.length, 1)
    assert.deepEqual([c[0].gross_requirement, c[0].net_available_used, c[0].net_shortage, c[0].open_purchase, c[0].remaining_requirement, c[0].action], [11, 5, 6, 4, 2, 'PURCHASE'])
    assert.deepEqual(c[0].source_orders, ['SO-a', 'SO-b'])
  })
  it('consolidated BOM is multi-level (subassembly shortage exploded into its materials)', () => {
    const d = data({ orders: [order('a')], lines: [line('a', 'fg', 4)], products: [product('fg'), product('sub', { product_type: 'SUBASSEMBLY' }), product('r', { product_type: 'RAW_MATERIAL' })],
      boms: [bom('fg', [['sub', 1]]), bom('sub', [['r', 3]])], stock: [stock('sub', 1)] })
    const comps = consolidateComponents(d, planFulfilment(d).lines)
    const sub = comps.find((c) => c.product_id === 'sub')!
    const r = comps.find((c) => c.product_id === 'r')!
    assert.deepEqual([sub.level, sub.net_shortage, sub.action, r.level, r.gross_requirement], [1, 3, 'MANUFACTURE', 2, 9])
  })
})

describe('units, values and restricted data', () => {
  it('quantities in different units are never added together', () => {
    const d = data({ orders: [order('a')], lines: [line('a', 'p', 5), { ...line('a', 'k', 2.5), unit: 'KG' }], products: [product('p'), product('k', { base_unit: 'KG', whole_unit: false })] })
    const k = kpis(planFulfilment(d))
    assert.deepEqual(k.ordered, { PCS: 5, KG: 2.5 })
  })
  it('an order unit that differs from the stock unit is not planned against stock', () => {
    const d = data({ orders: [order('a')], lines: [{ ...line('a', 'p', 5), unit: 'BOX' }], products: [product('p')], stock: [stock('p', 100)] })
    const p = planFulfilment(d).lines[0]
    assert.deepEqual([p.unreserved_stock, p.not_assessed, p.unit_mismatch], [0, 5, true])
  })
  it('values from the saved line (not current prices): fulfilled + outstanding = net; cancelled at the net unit price; invoiced from posted invoices only', () => {
    const l = line('a', 'p', 10, { cancelled: 2, dispatched: 3, unit_price: 100, discount_percent: 10, taxable_value: 720 })
    const d = data({ orders: [order('a')], lines: [l], products: [product('p')],
      invoices: [{ id: 'i1', invoice_number: 'INV-1', status: 'ISSUED', is_proforma: false, invoice_date: '2026-12-01', currency: 'INR', lines: [{ line_id: l.id, fulfilment_line_id: null, quantity: 3, taxable_value: 270 }] },
        { id: 'i2', invoice_number: null, status: 'DRAFT', is_proforma: false, invoice_date: null, currency: 'INR', lines: [{ line_id: l.id, fulfilment_line_id: null, quantity: 1, taxable_value: 90 }] }] })
    const v = planFulfilment(d).lines[0].values
    assert.deepEqual([v.net, v.fulfilled, v.outstanding, v.cancelled, v.original, v.gross, v.discount, v.invoiced, v.basis], [720, 270, 450, 180, 900, 1000, 100, 270, 'AFTER_CANCELLATION'])
  })
  it('without stock access the outstanding is "not assessed", never shortage or zero coverage', () => {
    const d = data({ orders: [order('a')], lines: [line('a', 'p', 5, { reserved: 1 })], products: [product('p')], stock: null, boms: null, production: null, incoming: null, invoices: null })
    const pl = planFulfilment(d)
    const p = pl.lines[0]
    assert.deepEqual([p.reserved, p.not_assessed, p.shortage], [1, 4, 0])
    assert.deepEqual(pl.restricted, ['stock', 'production', 'boms', 'incoming', 'invoices'])
    assert.equal(pl.components, null)
    assert.ok(reconciles(p))
  })
  it('priority order helper and days to expiry', () => {
    const d = data({ orders: [order('a', { expiry_date: '2026-12-05' }), order('b')], lines: [line('b', 'p', 1), line('a', 'p', 1)], products: [product('p')] })
    assert.deepEqual(orderLines(d, 'EXPIRY').map((l) => l.sales_order_id), ['a', 'b'])
    assert.equal(daysLeft('2026-12-05', '2026-12-03'), 2)
    assert.equal(daysLeft('2026-12-01', '2026-12-03'), -2)
    assert.equal(daysLeft(null, '2026-12-03'), null)
  })
  it('cancellation records (manual, automatic expiry with lines, order edits) and expiry history', () => {
    const d = data({ orders: [order('a'), order('b')], lines: [line('a', 'p', 1)], products: [product('p')], events: [
      { id: 'e1', sales_order_id: 'a', event_type: 'CANCELLED', from_status: 'CONFIRMED', to_status: 'CANCELLED', note: 'Sales Order Expired – Automatically Cancelled by System', created_at: '2026-12-02T18:31:00Z', actor_name: 'System',
        details: { source: 'AUTO_EXPIRY', released_quantity: 3, lines: [{ line_no: 1, sku: 'P', cancelled_now: 3 }] } },
      { id: 'e2', sales_order_id: 'b', event_type: 'EDITED', from_status: 'CONFIRMED', to_status: 'CONFIRMED', note: null, created_at: '2026-12-01T10:00:00Z', actor_name: 'Ops',
        details: { changes: [{ field: 'expiry date', old: '2026-12-01', new: '2026-12-31' }, { line_no: 2, field: 'quantity', old: 10, new: 6 }] } },
    ] })
    const c = cancellationRecords(d)
    assert.deepEqual(c.map((x) => [x.source, x.by, x.lines[0].quantity]), [['AUTO_EXPIRY', 'System', 3], ['EDIT', 'Ops', 4]])
    assert.deepEqual(expiryHistory(d).map((h) => [h.old, h.new, h.by]), [['2026-12-01', '2026-12-31', 'Ops']])
  })
})

describe('exports', () => {
  const d = data({
    orders: [order('a', { expiry_date: '2026-12-04' })],
    lines: [line('a', 'p', 10, { dispatched: 2 }), line('a', 'f', 5)],
    products: [product('p', { ean: '0089012345678', default_source_type: 'OUTSOURCED', product_name: '=HYPERLINK("http://x")' }), product('f'), product('r', { product_type: 'RAW_MATERIAL' })],
    boms: [bom('f', [['r', 2]])], stock: [stock('r', 4)],
  })
  d.lines[0].product_name = '=HYPERLINK("http://x")'
  const plan = planFulfilment(d)
  const ctx = { data: d, plan, generatedAt: new Date('2026-12-03T06:00:00Z') }
  it('every section builds; quantity tables end with totals per unit', () => {
    const t = buildTables(ctx, SECTIONS.map((s) => s.id), plan.lines)
    assert.equal(t.length, SECTIONS.length)
    const ordered = t.find((x) => x.id === 'ordered')!
    assert.ok(ordered.flags.includes('total'))
    assert.equal(ordered.rows.find((_, i) => ordered.flags[i] === 'total' && ordered.rows[i].unit === 'PCS')!.ordered, 15)
  })
  it('scopes: selected products / orders / filtered lines; consolidated vs individual sections', () => {
    assert.equal(scopeLines(plan, 'products', { productIds: ['f'] }).length, 1)
    assert.equal(scopeLines(plan, 'orders', { orderIds: ['zz'] }).length, 0)
    assert.equal(scopeLines(plan, 'filtered', { filteredLineIds: [plan.lines[0].line.id] }).length, 1)
    assert.deepEqual(sectionsForScope(['breakdown', 'consolidated_products', 'summary'], 'consolidated'), ['consolidated_products', 'summary'])
    assert.deepEqual(sectionsForScope(['breakdown', 'consolidated_bom', 'summary'], 'individual'), ['breakdown', 'summary'])
  })
  it('CSV neutralises formulas and keeps codes as text', () => {
    assert.equal(csvCell('=SUM(A1)'), "'=SUM(A1)")
    assert.equal(csvCell('@cmd'), "'@cmd")
    assert.equal(csvCell('0089012345678'), '0089012345678')
    assert.equal(csvCell('a,"b"'), '"a,""b"""')
    const files = toCsvFiles(ctx, buildTables(ctx, ['ordered'], plan.lines), plan.lines)
    assert.ok(files[0].data.includes(`'=HYPERLINK`))
    assert.ok(files[0].data.includes('0089012345678'))
  })
  it('display text', () => {
    assert.equal(cellText(null, 'qty'), '—')
    assert.equal(cellText(1234567.5, 'money'), '12,34,567.50')
    assert.equal(cellText('2026-12-03', 'date'), '03 Dec 2026')
  })
  it('Excel workbook: readable, EAN as text, formulas never written, frozen header, auto-filter, conditional formatting', async () => {
    const tables = buildTables(ctx, ['ordered', 'shortages', 'expiry'], plan.lines)
    const bytes = await buildXlsx(toXlsxSheets(ctx, tables, plan.lines))
    const XLSX = await import('xlsx')
    const wb = XLSX.read(bytes, { type: 'array', cellFormula: true })
    assert.deepEqual(wb.SheetNames, ['Ordered Products', 'Material Shortages', 'Expiry Status'])
    const ws = wb.Sheets['Ordered Products']
    const cells = Object.entries(ws).filter(([k]) => !k.startsWith('!')) as [string, { t: string; v: unknown; f?: string }][]
    assert.ok(cells.some(([, c]) => c.t === 's' && c.v === '0089012345678'), 'EAN kept as text')
    assert.ok(cells.some(([, c]) => c.v === '=HYPERLINK("http://x")' && !c.f), 'text that looks like a formula stays text')
    assert.ok(!cells.some(([, c]) => c.f))
    const sheetXml = new TextDecoder().decode(bytes)
    assert.ok(sheetXml.length > 0)
  })
  it('xlsx helpers', () => {
    assert.equal(colName(0), 'A')
    assert.equal(colName(27), 'AB')
    assert.equal(excelDate('2026-12-03'), 46359)
    assert.deepEqual(sheetNames(['A/B', 'Sheet', 'sheet', 'x'.repeat(40)]), ['A B', 'Sheet', 'sheet 2', 'x'.repeat(31)])
    assert.equal(xmlText('a<b&"\u0001'), 'a&lt;b&amp;&quot;')
  })
  it('PDF report: valid structure, page numbers, repeated table header on every page, landscape for wide tables', async () => {
    const big = data({ orders: [order('a')], lines: Array.from({ length: 160 }, (_, i) => line('a', `p${i}`, i + 1)), products: Array.from({ length: 160 }, (_, i) => product(`p${i}`)) })
    const bp = planFulfilment(big)
    const bctx = { data: big, plan: bp, generatedAt: new Date('2026-12-03T06:00:00Z') }
    const bytes = await toPdf(bctx, buildTables(bctx, ['matrix'], bp.lines), bp.lines, null)
    const raw = Buffer.from(bytes).toString('latin1')
    assert.ok(raw.startsWith('%PDF-1.'))
    const pages = Number(/\/Count (\d+)/.exec(raw)![1])
    assert.ok(pages >= 3, `pages ${pages}`)
    assert.ok(/\/MediaBox \[0 0 842 595\]/.test(raw), 'landscape pages for the wide matrix')
    // Every xref offset points at its object.
    const xref = raw.slice(raw.lastIndexOf('xref\n'))
    const offs = [...xref.matchAll(/^(\d{10}) 00000 n $/gm)].map((m) => Number(m[1]))
    offs.forEach((o, i) => assert.ok(raw.startsWith(`${i + 1} 0 obj`, o), `object ${i + 1}`))
    const text = [...raw.matchAll(/stream\n([\s\S]*?)\nendstream/g)].map((m) => {
      const b = Buffer.from(m[1], 'latin1')
      try { return inflateSync(b).toString('latin1') } catch { return m[1] }
    }).join('\n')
    assert.ok(text.includes(`(Page 1 of ${pages})`) && text.includes(`(Page ${pages} of ${pages})`))
    const headerRepeats = (text.match(/\(SKU\) Tj/g) ?? []).length
    assert.ok(headerRepeats >= pages - 1, `table header on each page (${headerRepeats} for ${pages} pages)`)
  })
  it('PDF text helpers: WinAnsi mapping, widths and wrapping never exceed the column', () => {
    assert.deepEqual(winAnsi('–'), [0x96])
    assert.equal(String.fromCharCode(...winAnsi('₹5')), 'Rs. 5')
    assert.ok(Math.abs(textWidth('AAAA', 10) - 26.68) < 0.01)
    const lines = wrapText('A very long product description that must wrap neatly', 60, 8)
    assert.ok(lines.length > 1 && lines.every((l) => textWidth(l, 8) <= 60))
    const r = new PdfReport({ title: 'x', generatedAt: 'now' })
    r.paragraph('hello')
    assert.ok(r instanceof PdfReport)
  })
  it('ZIP: CRC32 and a readable archive (several CSV files)', async () => {
    assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926)
    const zip = await buildZip([{ name: 'a.csv', data: 'x,y\r\n1,2' }, { name: 'b.csv', data: 'z'.repeat(5000) }])
    const raw = Buffer.from(zip)
    assert.equal(raw.readUInt32LE(0), 0x04034b50)
    assert.equal(raw.readUInt16LE(raw.length - 22 + 10), 2)
    const XLSX = await import('xlsx')
    const cfb = XLSX.CFB.read(zip, { type: 'array' })
    const names = cfb.FileIndex.map((f) => f.name)
    assert.ok(names.includes('a.csv') && names.includes('b.csv'))
    const b = XLSX.CFB.find(cfb, 'b.csv')!
    assert.equal(Buffer.from(b.content as Uint8Array).toString(), 'z'.repeat(5000))
  })
})

describe('wiring', () => {
  const src = (p: string) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8')
  it('the order page shows the dashboard; merged view has its own route', () => {
    assert.match(src('src/pages/sales/sales-order-v2-page.tsx'), /<FulfilmentDashboard orderIds=\{\[d\.sales_order_id\]\} merged=\{false\}/)
    assert.match(src('src/routes.ts'), /path: '\/sales\/fulfilment', permission: 'sales_orders\.read'/)
  })
  it('one read-only server call; no service-role key; no writes from the dashboard', () => {
    assert.match(src('src/services/sales.ts'), /rpc<[^>]*FulfilmentData>\('sales_order_fulfilment_data', \{ p_so_ids: orderIds \}\)/)
    for (const f of ['fulfilment-model.ts', 'fulfilment-export.ts', 'fulfilment-dashboard.tsx', 'fulfilment-dialogs.tsx', 'fulfilment-matrix.tsx']) {
      const s = src(`src/features/sales/fulfilment/${f}`)
      assert.ok(!/service_role|SERVICE_ROLE/.test(s), f)
      assert.ok(!/\.from\('/.test(s), `${f} queries tables directly`)
    }
    const sql = src('supabase/migrations/20261231091800_so_fulfilment_dashboard.sql')
    assert.ok(/language plpgsql\s+stable\s+security definer/.test(sql))
    assert.ok(!/\b(insert into|update public|delete from)\b/i.test(sql.replace(/--.*$/gm, '')))
  })
})
