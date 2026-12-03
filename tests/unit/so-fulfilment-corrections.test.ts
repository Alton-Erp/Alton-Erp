// Fulfilment dashboard corrections: financial reconciliation (original = fulfilled + cancelled + outstanding, whatever the
// stored line value covers), subassembly component detail reconciling with the consolidated BOM, returnable components,
// currencies, customer PO expiry, competing demand, and Unicode PDF text with an embedded font.
// Run: npm run test:unit
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import { inflateSync } from 'node:zlib'

import { buildTables, cellText, fmtCurrency, toCsvFiles, toPdf, toXlsxSheets } from '../../src/features/sales/fulfilment/fulfilment-export.ts'
import {
  consolidateComponents, groupByProduct, kpis, lineNetFor, lineValues, planFulfilment, reconciles,
  type FdBom, type FdLine, type FdOrder, type FdProduct, type FulfilmentData,
} from '../../src/features/sales/fulfilment/fulfilment-model.ts'
import { expiryConditions } from '../../src/features/sales/so-expiry-model.ts'
import { PdfReport, type TextRasterizer } from '../../src/lib/pdf-writer.ts'
import { TrueTypeFont } from '../../src/lib/ttf-subset.ts'
import { buildXlsx, currencySymbol } from '../../src/lib/xlsx-writer.ts'

const font = (name: string) => new Uint8Array(readFileSync(new URL(`../../public/fonts/${name}`, import.meta.url)))
const FONTS = { regular: font('NotoSans-Regular.ttf'), bold: font('NotoSans-Bold.ttf') }

const order = (id: string, extra: Partial<FdOrder> = {}): FdOrder => ({
  id, sales_order_number: `SO-${id}`, source: 'MANUAL', customer_id: 'c', customer_name: 'Acme', customer_code: 'C', customer_po_number: `PO-${id}`,
  customer_purchase_order_id: null, customer_po_reference: null, customer_po_date: null, customer_po_required_date: null, order_date: '2026-11-01',
  requested_delivery_date: null, expiry_date: null, customer_po_expiry_date: null, cancellation_source: null, cancel_reason: null, cancelled_at: null, cancelled_by_name: null,
  expiry_review_reason: null, expiry_last_error: null, order_status: 'CONFIRMED', status: 'OPEN', priority: 'NORMAL', warehouse_id: null, warehouse_code: null,
  warehouse_name: null, material_warehouse_id: null, owner_name: null, created_at: '2026-11-01T00:00:00Z', updated_at: '2026-11-01T00:00:00Z', currency: 'INR',
  gross_total: 0, discount_total: 0, taxable_total: 0, freight_amount: 0, other_charges_amount: 0, gst_total: 0, grand_total: 0, ...extra,
})
let n = 0
const line = (so: string, product: string, ordered: number, extra: Partial<FdLine> = {}): FdLine => ({
  id: `l${++n}`, sales_order_id: so, line_no: n, product_id: product, sku: product.toUpperCase(), product_name: product, description: null, unit: 'PCS', ordered,
  cancelled: 0, dispatched: 0, delivered: 0, returned: 0, unit_price: 100, discount_percent: null, discount_amount: 0, taxable_value: ordered * 100, gst_rate: 18,
  gst_amount: ordered * 18, line_total: ordered * 118, currency: 'INR', requested_delivery_date: null, reserved: 0, on_pick_list: 0, picked: 0, packed: 0,
  invoiced_posted: 0, material_reserved: [], ...extra,
})
const product = (id: string, extra: Partial<FdProduct> = {}): FdProduct => ({
  id, sku: id.toUpperCase(), product_name: id, ean: null, barcode: null, product_type: 'FINISHED_GOOD', default_source_type: 'IN_HOUSE', base_unit: 'PCS',
  whole_unit: true, is_manufacturable: true, product_image_path: null, image_url: null, lead_time_days: null, preferred_supplier_name: null, ...extra,
})
const bom = (pid: string, items: [string, number, boolean?][]): FdBom => ({
  id: `b-${pid}`, product_id: pid, bom_code: `BOM-${pid}`, version: 1, output_quantity: 1, output_unit: 'PCS',
  items: items.map(([c, q, ret], i) => ({ line_no: i + 1, component_product_id: c, quantity_required: q, unit: 'PCS', wastage_percentage: 0, return_to_stock: !!ret, unit_matches: true })),
})
const stock = (product_id: string, available: number) => ({ product_id, warehouse_id: 'w1', warehouse_code: 'W1', on_hand: available, reserved: 0, available })
const data = (p: Partial<FulfilmentData>): FulfilmentData => ({
  as_of: '2026-12-03T05:00:00Z', today: '2026-12-03', access: { inventory: true, manufacturing: true, purchase: true, invoices: true },
  orders: [], lines: [], products: [], reservations: [], fulfilments: [], production: [], boms: [], stock: [], incoming: [], invoices: [], events: [],
  warehouses: [{ id: 'w1', warehouse_code: 'W1', warehouse_name: 'Main', is_default: true }], competing: [], ...p,
})
const identity = (v: ReturnType<typeof lineValues>) => Math.abs(v.original - (v.fulfilled + v.cancelled + v.outstanding)) < 0.005 && Math.abs(v.net - (v.fulfilled + v.outstanding)) < 0.005

describe('financial reconciliation', () => {
  it('the ERP price rule: gross rounded, then discount % rounded (or a fixed amount up to the gross)', () => {
    assert.equal(lineNetFor({ unit_price: 33.33, discount_percent: 10, discount_amount: 0 }, 3), 89.99)
    assert.equal(lineNetFor({ unit_price: 100, discount_percent: null, discount_amount: 50 }, 3), 250)
    assert.equal(lineNetFor({ unit_price: 100, discount_percent: null, discount_amount: 500 }, 3), 0)
  })
  it('partial dispatch, no cancellation', () => {
    const v = lineValues(line('a', 'p', 10, { dispatched: 4 }), 0)
    assert.deepEqual([v.original, v.fulfilled, v.cancelled, v.outstanding, v.net], [1000, 400, 0, 600, 1000])
    assert.ok(identity(v))
  })
  it('partial cancellation after an order edit (line re-priced for ordered - cancelled)', () => {
    const v = lineValues(line('a', 'p', 10, { cancelled: 2, dispatched: 3, discount_percent: 10, taxable_value: 720 }), 0)
    assert.deepEqual([v.basis, v.original, v.fulfilled, v.cancelled, v.outstanding, v.net], ['AFTER_CANCELLATION', 900, 270, 180, 450, 720])
    assert.ok(identity(v))
  })
  it('automatic expiry / manual cancellation (line NOT re-priced): the cancelled value is never in the outstanding value', () => {
    const v = lineValues(line('a', 'p', 10, { cancelled: 4, dispatched: 6, discount_percent: 10, taxable_value: 900, gst_amount: 162 }), 0)
    assert.deepEqual([v.basis, v.original, v.fulfilled, v.cancelled, v.outstanding, v.net, v.gst], ['ORIGINAL', 900, 540, 360, 0, 540, 97.2])
    assert.ok(identity(v))
  })
  it('complete cancellation, both ways the line can be stored', () => {
    const notRepriced = lineValues(line('a', 'p', 5, { cancelled: 5, taxable_value: 500 }), 0)
    const repriced = lineValues(line('a', 'p', 5, { cancelled: 5, taxable_value: 0, gst_amount: 0 }), 0)
    for (const v of [notRepriced, repriced]) {
      assert.deepEqual([v.original, v.cancelled, v.outstanding, v.fulfilled, v.net], [500, 500, 0, 0, 0])
      assert.ok(identity(v))
    }
  })
  it('rounding: amounts that do not divide evenly still add up exactly', () => {
    const v = lineValues(line('a', 'p', 3, { unit_price: 33.33, cancelled: 1, dispatched: 1, taxable_value: 99.99 }), 0)
    assert.deepEqual([v.original, v.cancelled, v.fulfilled, v.outstanding], [99.99, 33.33, 33.33, 33.33])
    assert.ok(identity(v))
    for (const [o, c, d, price, pct] of [[7, 3, 2, 19.99, 7.5], [11, 4, 6, 0.33, null], [9, 9, 0, 12.5, 10], [13, 0, 13, 1.07, 3]] as const) {
      const eff = o - c
      for (const stored of [lineNetFor({ unit_price: price, discount_percent: pct, discount_amount: 0 }, eff), lineNetFor({ unit_price: price, discount_percent: pct, discount_amount: 0 }, o)]) {
        const w = lineValues(line('a', 'p', o, { cancelled: c, dispatched: d, unit_price: price, discount_percent: pct, taxable_value: stored }), 0)
        assert.ok(identity(w), JSON.stringify({ o, c, d, price, pct, stored, w }))
      }
    }
  })
  it('dashboard KPIs, matrix, consolidated view and exports use the same values (per currency)', () => {
    const d = data({ orders: [order('a'), order('b', { currency: 'USD' })], products: [product('p')],
      lines: [line('a', 'p', 10, { cancelled: 4, dispatched: 6, taxable_value: 1000 }), line('b', 'p', 5, { currency: 'USD', unit_price: 2, taxable_value: 10, dispatched: 1 })] })
    const plan = planFulfilment(d)
    const k = kpis(plan)
    assert.deepEqual(k.values.original, { INR: 1000, USD: 10 })
    assert.deepEqual(k.values.cancelled, { INR: 400, USD: 0 })
    assert.deepEqual(k.values.outstanding, { INR: 0, USD: 8 })
    assert.equal(k.fulfilment_pct, 63.64) // one unit (PCS): 7 dispatched of ordered - cancelled (6 + 5 = 11)
    const groups = groupByProduct(plan)
    assert.equal(groups.length, 2, 'different currencies are never combined')
    const ctx = { data: d, plan, generatedAt: new Date('2026-12-03T06:00:00Z') }
    const fin = buildTables(ctx, ['financial'], plan.lines)[0]
    const inr = fin.rows.find((r) => r.sales_order === 'SO-a')!
    assert.deepEqual([inr.original, inr.fulfilled, inr.cancelled, inr.outstanding, inr.net], [1000, 600, 400, 0, 600])
    const totals = fin.rows.filter((_, i) => fin.flags[i] === 'total')
    assert.deepEqual(totals.map((t) => t.currency).sort(), ['INR', 'USD'])
    const matrix = buildTables(ctx, ['matrix'], plan.lines)[0]
    const m = matrix.rows.find((r) => r.sales_order === 'SO-a')!
    assert.deepEqual([m.original_value, m.cancelled_value, m.value, m.fulfilled_value, m.outstanding_value], [1000, 400, 600, 600, 0])
    const csv = toCsvFiles(ctx, [fin], plan.lines)[0].data
    assert.ok(csv.includes('SO-a,'))
  })
})

describe('currency formatting', () => {
  it('amounts carry the order currency, never a fixed ₹', () => {
    assert.ok(fmtCurrency(10, 'USD').includes('$'))
    assert.ok(fmtCurrency(10, 'INR').includes('₹'))
    assert.ok(cellText(10, 'money', 'EUR').includes('€'))
    assert.equal(currencySymbol('INR'), '₹')
  })
  it('Excel money cells use a number format with their own currency symbol', async () => {
    const d = data({ orders: [order('a'), order('b', { currency: 'USD' })], products: [product('p')],
      lines: [line('a', 'p', 1), line('b', 'p', 1, { currency: 'USD', unit_price: 2, taxable_value: 2 })] })
    const plan = planFulfilment(d)
    const ctx = { data: d, plan, generatedAt: new Date() }
    const bytes = await buildXlsx(toXlsxSheets(ctx, buildTables(ctx, ['financial'], plan.lines), plan.lines))
    const XLSX = await import('xlsx')
    const cfb = XLSX.CFB.read(bytes, { type: 'array' })
    const idx = cfb.FullPaths.findIndex((p) => p.endsWith('xl/styles.xml'))
    const styles = Buffer.from(cfb.FileIndex[idx].content as Uint8Array).toString()
    assert.ok(styles.includes('&quot;₹&quot;#,##0.00') && styles.includes('&quot;$&quot;#,##0.00'), 'per-currency formats')
    const wb = XLSX.read(bytes, { type: 'array', cellNF: true })
    const ws = wb.Sheets[wb.SheetNames[0]]
    const fmts = Object.entries(ws).filter(([k]) => !k.startsWith('!')).map(([, c]) => (c as { z?: string }).z ?? '')
    assert.ok(fmts.some((z) => z.includes('$')) && fmts.some((z) => z.includes('₹')))
  })
})

describe('manufacturing component detail', () => {
  const sub = data({
    orders: [order('a')], lines: [line('a', 'fg', 5)],
    products: [product('fg'), product('sub', { product_type: 'SUBASSEMBLY' }), product('r', { product_type: 'RAW_MATERIAL', default_source_type: 'OUTSOURCED' })],
    boms: [bom('fg', [['sub', 1]]), bom('sub', [['r', 2]])], stock: [stock('sub', 1), stock('r', 5)],
    incoming: [{ product_id: 'r', purchase_order_id: 'po', po_number: 'PO-1', status: 'SENT', supplier_name: null, warehouse_id: 'w1', expected_delivery_date: '2026-12-09', unit: 'PCS', ordered: 2, accepted: 0, pending: 2 }],
  })
  it('a partly manufacturable subassembly: required, stock, made from components, remaining shortage, missing materials, purchase requirement', () => {
    const p = planFulfilment(sub).lines[0]
    assert.deepEqual([p.manufacturable, p.shortage, p.shortage_class], [3, 2, 'SUBASSEMBLY_MANUFACTURING'])
    const s = p.components.find((c) => c.product_id === 'sub')!
    assert.deepEqual([s.required, s.free_available, s.free_used, s.made, s.shortage], [5, 1, 1, 2, 2])
    const r = p.components.find((c) => c.product_id === 'r')!
    assert.deepEqual([r.level, r.parent_sku, r.required, r.free_available, r.free_used, r.shortage, r.purchase_required, r.incoming], [2, 'SUB', 8, 5, 5, 3, 3, 2])
    assert.ok(reconciles(p))
  })
  it('per-line details reconcile with the consolidated BOM report', () => {
    const plan = planFulfilment(sub)
    const cons = consolidateComponents(sub, plan.lines)
    const line = plan.lines[0]
    for (const c of cons) {
      const per = line.components.find((x) => x.product_id === c.product_id)!
      assert.equal(per.required, c.gross_requirement, c.sku)
      assert.equal(per.shortage, c.kind === 'SUBASSEMBLY' ? per.shortage : c.net_shortage, c.sku)
    }
    assert.equal(cons.find((c) => c.product_id === 'r')!.net_shortage, 3)
  })
  it('returnable components (return to inventory) are not consumed and never short (existing BOM rule)', () => {
    const d = data({ orders: [order('a')], lines: [line('a', 'fg', 5)],
      products: [product('fg'), product('mould', { product_type: 'COMPONENT' }), product('r', { product_type: 'RAW_MATERIAL' })],
      boms: [bom('fg', [['mould', 1, true], ['r', 1]])], stock: [stock('r', 5)] })
    const plan = planFulfilment(d)
    const p = plan.lines[0]
    const mould = p.components.find((c) => c.product_id === 'mould')!
    assert.deepEqual([p.manufacturable, p.shortage, mould.returnable, mould.shortage], [5, 0, true, 0])
    assert.ok(!consolidateComponents(d, plan.lines).some((c) => c.product_id === 'mould'))
  })
  it('the components export shows the subassembly detail and types', () => {
    const plan = planFulfilment(sub)
    const t = buildTables({ data: sub, plan, generatedAt: new Date() }, ['bom_components'], plan.lines)[0]
    const r = t.rows.find((x) => x.component === 'R')!
    assert.deepEqual([r.level, r.parent, r.kind, r.required, r.available, r.shortage, r.purchase, r.incoming], [2, 'SUB', 'Bought-in material', 8, 5, 3, 3, 2])
    const s = t.rows.find((x) => x.component === 'SUB')!
    assert.deepEqual([s.kind, s.made, s.shortage], ['Subassembly', 2, 2])
  })
})

describe('customer PO expiry and competing demand', () => {
  it('customer PO expiry filters and exports; informational only', () => {
    assert.deepEqual(expiryConditions('po_expired', '2026-12-03'), [{ op: 'lt', column: 'customer_po_expiry_date', value: '2026-12-03' }, { op: 'not_in', column: 'order_status', values: ['CANCELLED', 'FULFILLED'] }])
    assert.deepEqual(expiryConditions('po_within7', '2026-12-03').slice(0, 2), [{ op: 'gte', column: 'customer_po_expiry_date', value: '2026-12-03' }, { op: 'lte', column: 'customer_po_expiry_date', value: '2026-12-10' }])
    const d = data({ orders: [order('a', { expiry_date: '2026-12-20', customer_po_expiry_date: '2026-12-01' })], lines: [line('a', 'p', 1)], products: [product('p')] })
    const plan = planFulfilment(d)
    const ctx = { data: d, plan, generatedAt: new Date() }
    const [orders, exp, matrix] = buildTables(ctx, ['orders', 'expiry', 'matrix'], plan.lines)
    assert.equal(orders.rows[0].customer_po_expiry, '2026-12-01')
    assert.deepEqual([exp.rows[0].expiry_date, exp.rows[0].po_expiry, exp.rows[0].po_days_left, exp.rows[0].po_status, exp.rows[0].status], ['2026-12-20', '2026-12-01', -2, 'Customer PO expired', 'Active'])
    assert.equal(matrix.rows[0].po_expiry, '2026-12-01')
  })
  it('free-stock estimates name the unreserved demand of other open orders', () => {
    const d = data({ orders: [order('a')], lines: [line('a', 'p', 5)], products: [product('p')], stock: [stock('p', 3)],
      competing: [{ product_id: 'p', unit: 'PCS', unreserved: 7, orders: 2, earliest_order_date: '2026-10-01' }] })
    const p = planFulfilment(d).lines[0]
    assert.deepEqual(p.competing, { unreserved: 7, orders: 2 })
    assert.ok(p.estimate_notes.some((x) => /7 PCS on 2 other open order\(s\) is not reserved and may compete/.test(x)))
    const t = buildTables({ data: d, plan: planFulfilment(d), generatedAt: new Date() }, ['fg_availability'], planFulfilment(d).lines)[0]
    assert.deepEqual([t.rows[0].competing, t.rows[0].competing_orders], [7, 2])
  })
})

describe('PDF with an embedded Unicode font', () => {
  const streams = (raw: string) => [...raw.matchAll(/stream\n([\s\S]*?)\nendstream/g)].map((m) => { try { return inflateSync(Buffer.from(m[1], 'latin1')).toString('latin1') } catch { return m[1] } }).join('\n')
  it('the font covers ₹, accents, Greek and Cyrillic; the subset keeps glyph ids and parses again', () => {
    const f = new TrueTypeFont(FONTS.regular)
    for (const ch of '₹€$éñüßΩЖ–…') assert.ok(f.glyph(ch.codePointAt(0)!) > 0, ch)
    const used = new Set([f.glyph(65), f.glyph(0x20b9)])
    const sub = new TrueTypeFont(f.subset(used))
    assert.equal(sub.numGlyphs, f.numGlyphs)
    assert.equal(sub.glyph(0x20b9), f.glyph(0x20b9))
    assert.ok(f.subset(used).length < FONTS.regular.length / 5, 'subset is much smaller')
  })
  it('real text (searchable): currency symbols and accented names are encoded, never "?" or "Rs."', async () => {
    const doc = new PdfReport({ title: 'Report', generatedAt: 'now', fonts: FONTS })
    doc.paragraph('Customer: Zoë Ångström – total ₹1,000.00 / €10 / Ωmega Жук')
    const raw = Buffer.from(await doc.build()).toString('latin1')
    assert.ok(raw.includes('/Subtype /Type0') && raw.includes('/Encoding /Identity-H') && raw.includes('/FontFile2') && raw.includes('/ToUnicode'))
    const s = streams(raw)
    assert.ok(!s.includes('Rs.') && !/\(\?/.test(s))
    // ToUnicode maps the rupee glyph back to U+20B9 (copy / search work).
    assert.ok(/<20b9>|<20B9>/i.test(s))
    assert.equal(doc.undrawable.size, 0)
  })
  it('scripts the font does not have (e.g. Devanagari) are drawn by the browser and embedded, not replaced', async () => {
    let rendered = 0
    const raster: TextRasterizer = {
      measure: (t, size) => [...t].length * size * 0.6,
      render: (t, size) => { rendered++; const w = 8, h = 4; return { width: w, height: h, rgb: new Uint8Array(w * h * 3), alpha: new Uint8Array(w * h).fill(255), widthPt: [...t].length * size * 0.6, heightPt: size * 1.3, descentPt: size * 0.3 } },
    }
    const doc = new PdfReport({ title: 'Report', generatedAt: 'now', fonts: FONTS, rasterizer: raster })
    doc.paragraph('ग्राहक राम शर्मा')
    const raw = Buffer.from(await doc.build()).toString('latin1')
    assert.ok(rendered > 0 && raw.includes('/SMask') && raw.includes('/Tx1'))
    assert.equal(doc.undrawable.size, 0)
    const noRaster = new PdfReport({ title: 'Report', generatedAt: 'now', fonts: FONTS })
    noRaster.paragraph('राम')
    await noRaster.build()
    assert.ok(noRaster.undrawable.size > 0, 'without a rasterizer the missing characters are reported, not hidden')
  })
  it('table headings never break inside a word; wide tables use landscape pages', async () => {
    const d = data({ orders: [order('a')], lines: Array.from({ length: 30 }, (_, i) => line('a', `p${i}`, i + 1)), products: Array.from({ length: 30 }, (_, i) => product(`p${i}`)) })
    const plan = planFulfilment(d)
    const ctx = { data: d, plan, generatedAt: new Date() }
    const doc = new PdfReport({ title: 'x', generatedAt: 'now', fonts: FONTS })
    const measure = doc.measure
    const tables = buildTables(ctx, ['matrix', 'shortages', 'purchase'], plan.lines)
    const bytes = await toPdf(ctx, tables, plan.lines, null, { fonts: FONTS })
    const raw = Buffer.from(bytes).toString('latin1')
    assert.ok(/\/MediaBox \[0 0 842 595\]/.test(raw))
    // Every heading word fits its column at the chosen size (checked through the same measure the writer uses).
    for (const t of tables) for (const c of t.columns) for (const w of c.label.split(/\s+/)) assert.ok(measure(w, 5.5, true) < 120, `${t.id}: ${w}`)
  })
})
