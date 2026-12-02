// Sales order "Import from Excel" (one order form): column mapping, identifiers, Product Master matching,
// duplicates, quantities, pricing / GST through the existing order functions, batch lookups and wiring.
// Run: npm run test:unit
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'

import { parseWorkbookCells } from '../../src/features/products/spreadsheet.ts'
import { isInterState, priceLine, priceOrder } from '../../src/features/sales/sales-v2-model.ts'
import { LOOKUP_CHUNKS, lookupProducts, lookupRows, type LookupDeps } from '../../src/features/sales/so-excel-import-lookup.ts'
import {
  SO_IMPORT_LIMITS, SO_IMPORT_TEMPLATE_INSTRUCTIONS, SO_IMPORT_TEMPLATE_ROWS, buildImportLines, classifyRows, countDataRows, detectHeaderRow, emptyLookup,
  errorReportRows, extractRows, mappingProblems, quantityProblem, readIdentifier, rowMatchesSearch, sheetColumns, suggestMapping, summarize, totalQuantityLabel,
  type ImportRow, type LookupState, type ProductInfo, type SheetCell,
} from '../../src/features/sales/so-excel-import-model.ts'
import { putSoImport, takeSoImport } from '../../src/features/sales/so-import-handoff.ts'

const read = (p: string) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8')
const t = (v: string | number | null): SheetCell => ({ text: v === null ? '' : String(v), value: v })
const sheet = (rows: (string | number | null)[][]) => rows.map((r) => r.map(t))

const product = (id: string, extra: Partial<ProductInfo> = {}): ProductInfo => ({
  id, sku: `SKU-${id}`, name: `Product ${id}`, description: null, ean: null, barcode: null, hsn: '6910', unit: 'PCS', price: 1000, gstRate: 18,
  active: true, archived: false, available: 1000, trackBatches: false, trackExpiry: false, ...extra,
})

/** A Product Master in memory, with the same rules as the database (SKU case-insensitive, EAN and barcode exact). */
function master(list: ProductInfo[]) {
  const calls = { identifiers: 0, ean: 0, ids: 0, stock: 0 }
  const deps: LookupDeps = {
    async checkIdentifiers(skus, barcodes) {
      calls.identifiers++
      const out: { kind: string; value: string; product_id: string }[] = []
      for (const p of list) if (skus.includes(p.sku.toLowerCase())) out.push({ kind: 'sku', value: p.sku, product_id: p.id })
      for (const p of list) if (p.barcode && barcodes.includes(p.barcode)) out.push({ kind: 'barcode', value: p.barcode, product_id: p.id })
      return out
    },
    async productsByEan(eans) { calls.ean++; return list.filter((p) => p.ean && eans.includes(p.ean)).map((p) => ({ ...p, available: null })) },
    async productsByIds(ids) { calls.ids++; return list.filter((p) => ids.includes(p.id)).map((p) => ({ ...p, available: null })) },
    async stockByIds(ids) { calls.stock++; return list.filter((p) => ids.includes(p.id)).map((p) => ({ product_id: p.id, available: p.available ?? 0 })) },
  }
  return { deps, calls }
}

const row = (n: number, ean: string, sku: string, quantity: string, extra: Partial<ImportRow> = {}): ImportRow => ({
  key: String(n), rowNumber: n, ean, sku, quantity, eanIssue: null, skuIssue: null, eanFromNumber: false, skuFromNumber: false, ...extra,
})

async function classify(rows: ImportRow[], list: ProductInfo[], overrides = {}) {
  const { deps } = master(list)
  const state = await lookupRows(rows, emptyLookup(), deps)
  return { rows: classifyRows(rows, state, overrides), state }
}

const P1 = product('1', { ean: '8901234567890', sku: 'WC-100' })
const P2 = product('2', { ean: '8901234567906', sku: 'WB-200', barcode: 'BAR-200' })
const P3 = product('3', { sku: 'KG-ITEM', unit: 'KG', price: 50, gstRate: 5, available: 10 })

describe('column mapping', () => {
  it('suggests the mapping from common header names in any order, with extra columns', () => {
    const rows = sheet([['Remarks', 'Order Qty', 'Article Number', 'GTIN', 'Colour'], ['x', 5, 'WC-100', '8901234567890', 'white']])
    const h = detectHeaderRow(rows)
    assert.equal(h, 0)
    assert.deepEqual(suggestMapping(sheetColumns(rows, h)), { ean: 3, sku: 2, quantity: 1 })
    for (const [header, field] of [['EAN Code', 'ean'], ['EAN13', 'ean'], ['Barcode', 'ean'], ['Product Barcode', 'ean'], ['SKU Code', 'sku'], ['Item Code', 'sku'],
      ['Product Code', 'sku'], ['Material Code', 'sku'], ['Qty', 'quantity'], ['Quantity', 'quantity'], ['Order Quantity', 'quantity'], ['Required Quantity', 'quantity'], ['Units', 'quantity']]) {
      const m = suggestMapping(sheetColumns(sheet([[header], ['1']]), 0)) as Record<string, number | null>
      assert.equal(m[field], 0, header)
    }
  })
  it('finds the header row below a title, and labels blank or repeated headers by column letter', () => {
    const rows = sheet([['Purchase order from Xylo'], [], ['SKU', 'Qty', 'Qty', ''], ['WC-100', 1, 2, 'note']])
    assert.equal(detectHeaderRow(rows), 2)
    const cols = sheetColumns(rows, 2)
    assert.deepEqual(cols.map((c) => c.label), ['SKU', 'Qty (column B)', 'Qty (column C)', 'Column D (no header)'])
  })
  it('needs Quantity and at least one identifier; EAN and SKU may both be mapped; one column per field', () => {
    assert.deepEqual(mappingProblems({ ean: null, sku: null, quantity: null }), ['Map the EAN / Barcode column, the SKU column, or both.', 'Map the Quantity column.'])
    assert.deepEqual(mappingProblems({ ean: 0, sku: 1, quantity: 2 }), [])
    assert.deepEqual(mappingProblems({ ean: null, sku: 1, quantity: 2 }), [])
    assert.deepEqual(mappingProblems({ ean: 1, sku: 1, quantity: 2 }), ['Each ERP field needs its own Excel column.'])
  })
})

describe('rows and identifiers', () => {
  it('ignores completely blank rows; counts data rows; Excel row numbers kept', () => {
    const rows = sheet([['EAN', 'SKU', 'Qty'], ['', 'A', 1], [null, null, null], ['', '', ''], ['', 'B', 2]])
    assert.equal(countDataRows(rows, 0), 2)
    assert.deepEqual(extractRows(rows, 0, { ean: 0, sku: 1, quantity: 2 }).map((r) => [r.rowNumber, r.sku, r.quantity]), [[2, 'A', '1'], [5, 'B', '2']])
  })
  it('keeps leading zeros of text identifiers; writes 13-digit numbers in full (never 8.9E+12)', () => {
    assert.deepEqual(readIdentifier(t('0012345678905')), { value: '0012345678905', issue: null, fromNumber: false })
    assert.deepEqual(readIdentifier({ text: '8.90123E+12', value: 8901234567890 }), { value: '8901234567890', issue: null, fromNumber: true })
  })
  it('flags identifiers Excel already changed instead of guessing', () => {
    assert.match(readIdentifier(t('8.90123E+12')).issue ?? '', /scientific notation/)
    assert.match(readIdentifier({ text: '1.23457E+19', value: 1.2345678901234567e19 }).issue ?? '', /rounded or scientific/)
    assert.match(readIdentifier({ text: '12.5', value: 12.5 }).issue ?? '', /rounded or scientific/)
  })
  it('strips invisible characters and thousands separators', () => {
    assert.equal(readIdentifier(t('​WC-100 ')).value, 'WC-100')
    assert.equal(extractRows(sheet([['SKU', 'Qty'], ['A', '1,000'], ['B', '1,00,000']]), 0, { ean: null, sku: 0, quantity: 1 }).map((r) => r.quantity).join(), '1000,100000')
  })
  it('rejects empty, non-numeric, zero and negative quantities; unit rules (whole pieces, 3 decimals)', () => {
    assert.equal(quantityProblem('', null), 'Quantity is empty.')
    assert.match(quantityProblem('ten', null)!, /not a number/)
    assert.equal(quantityProblem('0', null), 'Quantity must be greater than zero.')
    assert.equal(quantityProblem('-5', null), 'Quantity cannot be negative.')
    assert.equal(quantityProblem('2.5', 'PCS'), 'PCS is counted in whole pieces.')
    assert.equal(quantityProblem('2.0', 'PCS'), null)
    assert.equal(quantityProblem('1.2345', 'KG'), 'Use at most 3 decimals.')
    assert.equal(quantityProblem('1.125', 'KG'), null)
  })
})

describe('Product Master matching', () => {
  it('EAN only, SKU only (case-insensitive), both identifiers of the same product', async () => {
    const { rows } = await classify([row(2, '8901234567890', '', '5'), row(3, '', 'wb-200', '2'), row(4, '8901234567890', 'WC-100', '1')], [P1, P2])
    assert.deepEqual(rows.map((r) => [r.product?.id, r.matchedBy, r.tags[0], r.importable]), [['1', 'EAN', 'MATCHED', true], ['2', 'SKU', 'MATCHED', true], ['1', 'EAN_SKU', 'MATCHED', true]])
  })
  it('the EAN column also matches the barcode field', async () => {
    const { rows } = await classify([row(2, 'BAR-200', '', '1')], [P1, P2])
    assert.equal(rows[0].product?.id, '2')
  })
  it('EAN and SKU of different products: identifier conflict, nothing chosen, both offered', async () => {
    const { rows } = await classify([row(2, '8901234567890', 'WB-200', '1')], [P1, P2])
    assert.equal(rows[0].tags[0], 'CONFLICT')
    assert.equal(rows[0].importable, false)
    assert.equal(rows[0].product, null)
    assert.deepEqual(rows[0].candidates.map((c) => c.id), ['1', '2'])
  })
  it('one identifier matches, the other is unknown: requires review with the product suggested (not chosen)', async () => {
    const { rows } = await classify([row(2, '8901234567890', 'NOPE', '1'), row(3, '0000000000000', 'WC-100', '1')], [P1])
    assert.deepEqual(rows.map((r) => [r.tags[0], r.importable, r.candidates.map((c) => c.id).join()]), [['REVIEW', false, '1'], ['REVIEW', false, '1']])
  })
  it('unknown products: not found (never created, no fuzzy match)', async () => {
    const { rows } = await classify([row(2, '', 'WC-10', '1'), row(3, '', '', '1')], [P1])
    assert.deepEqual(rows.map((r) => [r.tags[0], r.messages[0]]), [['NOT_FOUND', 'SKU WC-10 is not in the Product Master.'], ['NOT_FOUND', 'No EAN or SKU in this row.']])
  })
  it('duplicate Product Master identifiers (a barcode equal to another product\'s EAN): ambiguous → review; the SKU resolves it', async () => {
    const twin = product('9', { sku: 'TWIN', barcode: '8901234567890' })
    const { rows } = await classify([row(2, '8901234567890', '', '1'), row(3, '8901234567890', 'TWIN', '1')], [P1, twin])
    assert.equal(rows[0].tags[0], 'REVIEW')
    assert.match(rows[0].messages[0], /matches 2 products/)
    assert.deepEqual(rows[0].candidates.map((c) => c.id).sort(), ['1', '9'])
    assert.equal(rows[1].product?.id, '9')
    assert.equal(rows[1].importable, true)
  })
  it('leading zeros: the code is matched exactly as written; a number that lost them is not guessed', async () => {
    const zero = product('z', { sku: '00123' })
    const { rows } = await classify([row(2, '', '00123', '1'), row(3, '', '123', '1', { skuFromNumber: true })], [zero])
    assert.equal(rows[0].product?.id, 'z')
    assert.equal(rows[1].tags[0], 'NOT_FOUND')
    assert.match(rows[1].messages[0], /zeros were lost/)
  })
  it('an identifier changed by Excel needs review even when the other one matches', async () => {
    const { rows } = await classify([row(2, '8.90123E+12', 'WC-100', '1', { eanIssue: 'changed' })], [P1])
    assert.equal(rows[0].tags[0], 'REVIEW')
    assert.equal(rows[0].importable, false)
    assert.deepEqual(rows[0].candidates.map((c) => c.id), ['1'])
  })
  it('inactive and archived products are not imported (review)', async () => {
    const off = product('5', { sku: 'OFF', active: false })
    const gone = product('6', { sku: 'GONE', archived: true })
    const { rows } = await classify([row(2, '', 'OFF', '1'), row(3, '', 'GONE', '1')], [off, gone])
    assert.deepEqual(rows.map((r) => [r.tags[0], r.importable]), [['REVIEW', false], ['REVIEW', false]])
    assert.match(rows[0].messages.join(' '), /OFF is inactive/)
    assert.match(rows[1].messages.join(' '), /GONE is archived/)
  })
  it('invalid quantity on a matched product: not importable; product still shown', async () => {
    const { rows } = await classify([row(2, '', 'WC-100', '2.5'), row(3, '', 'WC-100', '-1'), row(4, '', 'WC-100', 'abc')], [P1])
    for (const r of rows) { assert.equal(r.tags[0], 'INVALID_QTY'); assert.equal(r.importable, false); assert.equal(r.product?.id, '1') }
  })
  it('manual choice (candidate or product search) confirms the row', async () => {
    const { state } = await classify([], [P1, P2])
    const { deps } = master([P1, P2])
    const s2 = await lookupProducts(['2'], state, deps)
    const rows = classifyRows([row(2, '8901234567890', 'WB-200', '3')], s2, { 2: { productId: '2' } })
    assert.deepEqual([rows[0].product?.id, rows[0].matchedBy, rows[0].importable], ['2', 'MANUAL', true])
  })
})

describe('duplicates, stock and pricing', () => {
  it('duplicate Excel rows: flagged; combined (quantities summed exactly) by default, or kept separate', async () => {
    const { rows } = await classify([row(2, '', 'KG-ITEM', '0.1'), row(3, '', 'kg-item', '0.2'), row(4, '', 'WC-100', '1')], [P1, P3])
    assert.deepEqual(rows[0].duplicateOf, [3])
    assert.ok(rows[0].tags.includes('DUPLICATE') && rows[0].importable)
    const combined = buildImportLines(rows, 'combine')
    assert.equal(combined.combinedRows, 1)
    assert.deepEqual(combined.lines.map((l) => [l.product.id, l.quantity, l.sourceRows.join()]), [['3', '0.3', '2,3'], ['1', '1', '4']])
    const separate = buildImportLines(rows, 'separate')
    assert.deepEqual(separate.lines.map((l) => l.quantity), ['0.1', '0.2', '1'])
    assert.equal(totalQuantityLabel(combined.lines), '0.3 KG · 1 PCS')
  })
  it('insufficient stock across all rows of a product: a warning, still importable', async () => {
    const { rows } = await classify([row(2, '', 'KG-ITEM', '6'), row(3, '', 'KG-ITEM', '6')], [P3])
    assert.ok(rows.every((r) => r.tags.includes('INSUFFICIENT_STOCK') && r.importable))
    assert.match(rows[0].messages.join(' '), /Only 10 KG available for 12 KG/)
    const s = summarize(rows)
    assert.deepEqual([s.matched, s.stockWarnings, s.duplicates, s.blocking], [2, 2, 2, 0])
  })
  it('price and GST rate from the Product Master (no customer-specific pricing exists); amounts by the order\'s own priceLine', async () => {
    const { rows } = await classify([row(2, '', 'WC-100', '3')], [P1])
    assert.deepEqual(rows[0].pricing, priceLine({ quantity: 3, unitPrice: 1000, discountPercent: null, discountAmount: null, gstRate: 18 }))
    assert.deepEqual(rows[0].pricing, { gross: 3000, discount: 0, taxable: 3000, gst: 540, total: 3540 })
    assert.doesNotMatch(read('src/services/so-excel-import.ts'), /customer_price|price_list/)
  })
  it('CGST + SGST within the state, IGST between states: the imported lines go through the order\'s priceOrder', async () => {
    const { rows } = await classify([row(2, '', 'WC-100', '3'), row(3, '', 'KG-ITEM', '2')], [P1, P3])
    const lines = buildImportLines(rows, 'combine').lines.map((l) => ({ quantity: Number(l.quantity), unitPrice: l.product.price, discountPercent: null, discountAmount: null, gstRate: l.product.gstRate }))
    const charges = { freight: 0, other: 0, gstRate: 18 }
    const intra = priceOrder(lines, charges, isInterState('27AAAAA0000A1Z5', '27BBBBB0000B1Z5'))
    assert.deepEqual([intra.taxable, intra.gst, intra.cgst, intra.sgst, intra.igst, intra.grandTotal], [3100, 545, 272.5, 272.5, 0, 3645])
    const inter = priceOrder(lines, charges, isInterState('27AAAAA0000A1Z5', '29BBBBB0000B1Z5'))
    assert.deepEqual([inter.cgst, inter.sgst, inter.igst, inter.grandTotal], [0, 0, 545, 3645])
  })
  it('summary, search and error report (only the rows that are not imported, with reasons)', async () => {
    const { rows } = await classify([row(2, '', 'WC-100', '1'), row(3, '', 'NOPE', '1'), row(4, '8901234567890', 'WB-200', '1'), row(5, '', 'WB-200', '0')], [P1, P2])
    assert.deepEqual(summarize(rows), { total: 4, matched: 1, notFound: 1, duplicates: 0, invalidQty: 1, conflicts: 1, review: 0, stockWarnings: 0, blocking: 3 })
    assert.ok(rowMatchesSearch(rows[0], 'product 1') && rowMatchesSearch(rows[1], 'nope') && !rowMatchesSearch(rows[1], 'wc-100'))
    const report = errorReportRows(rows)
    assert.deepEqual(report[0], ['Excel Row', 'EAN', 'SKU', 'Quantity', 'Status', 'Reason'])
    assert.deepEqual(report.slice(1).map((r) => [r[0], r[4]]), [[3, 'Product not found'], [4, 'Identifier conflict'], [5, 'Invalid quantity']])
  })
})

describe('batch lookups, large files and network failures', () => {
  it('5,000 rows: identifiers in batches (never one request per row), all classified quickly', async () => {
    const list = Array.from({ length: 5000 }, (_, i) => product(`p${i}`, { sku: `BULK-${i}` }))
    const { deps, calls } = master(list)
    const rows = list.map((p, i) => row(i + 2, '', p.sku, '2'))
    const started = Date.now()
    const state = await lookupRows(rows, emptyLookup(), deps)
    const out = classifyRows(rows, state)
    assert.equal(calls.identifiers, Math.ceil(5000 / LOOKUP_CHUNKS.identifiers))
    assert.equal(calls.ids, Math.ceil(5000 / LOOKUP_CHUNKS.ids))
    assert.equal(summarize(out).matched, 5000)
    assert.ok(Date.now() - started < 5000, `took ${Date.now() - started} ms`)
    assert.equal(SO_IMPORT_LIMITS.maxRows, 5000)
  })
  it('EAN column queried only with EAN-8 / EAN-13 values; other codes only against barcodes', async () => {
    const { deps, calls } = master([P1])
    await lookupRows([row(2, 'ABC', '', '1'), row(3, '12345', '', '1')], emptyLookup(), deps)
    assert.equal(calls.ean, 0)
    await lookupRows([row(2, '8901234567890', '', '1')], emptyLookup(), deps)
    assert.equal(calls.ean, 1)
  })
  it('a failed lookup rejects and leaves the previous state; retrying succeeds; already searched codes are not asked again', async () => {
    const { deps, calls } = master([P1])
    let fail = true
    const flaky: LookupDeps = { ...deps, checkIdentifiers: (s, b) => (fail ? Promise.reject(new Error('Failed to fetch')) : deps.checkIdentifiers(s, b)) }
    const before = emptyLookup()
    await assert.rejects(lookupRows([row(2, '', 'WC-100', '1')], before, flaky), /Failed to fetch/)
    assert.equal(before.searchedSkus.size, 0)
    fail = false
    const after = await lookupRows([row(2, '', 'WC-100', '1')], before, flaky)
    assert.equal(classifyRows([row(2, '', 'WC-100', '1')], after)[0].importable, true)
    const n = calls.identifiers
    await lookupRows([row(2, '', 'WC-100', '1')], after, flaky)
    assert.equal(calls.identifiers, n)
  })
  it('stock that cannot be read (no inventory access) is unknown, not an error', async () => {
    const { deps } = master([P1])
    const state: LookupState = await lookupRows([row(2, '', 'WC-100', '1000000')], emptyLookup(), { ...deps, stockByIds: () => Promise.reject(new Error('permission denied')) })
    const [r] = classifyRows([row(2, '', 'WC-100', '1000000')], state)
    assert.equal(r.product?.available, null)
    assert.ok(r.importable && !r.tags.includes('INSUFFICIENT_STOCK'))
  })
})

describe('reading real workbooks (SheetJS)', async () => {
  const XLSX = await import('xlsx')
  const book = (sheets: Record<string, unknown[][]>) => {
    const wb = XLSX.utils.book_new()
    for (const [name, rows] of Object.entries(sheets)) XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), name)
    return XLSX.write(wb, { bookType: 'xlsx', type: 'array' }) as ArrayBuffer
  }
  it('multiple worksheets; a 13-digit numeric EAN is read exactly; text codes keep leading zeros', async () => {
    const wb = await parseWorkbookCells(book({ Notes: [['Read me']], Order: [['GTIN', 'Item Code', 'Qty'], [8901234567890, '00123', 4], [], ['', 'B', 2]] }), { csv: false })
    assert.deepEqual(wb.sheetNames, ['Notes', 'Order'])
    const cells = wb.cells('Order')
    const m = suggestMapping(sheetColumns(cells, detectHeaderRow(cells)))
    const rows = extractRows(cells, 0, m)
    assert.deepEqual(rows.map((r) => [r.rowNumber, r.ean, r.sku, r.quantity]), [[2, '8901234567890', '00123', '4'], [4, '', 'B', '2']])
  })
  it('CSV is read as text: leading zeros kept, no number conversion; scientific notation in the file is flagged', async () => {
    const csv = new TextEncoder().encode('﻿EAN,SKU,Quantity\r\n0890123456789,007,10\r\n8.90123E+12,X,1\r\n').buffer as ArrayBuffer
    const wb = await parseWorkbookCells(csv, { csv: true })
    const rows = extractRows(wb.cells(wb.sheetNames[0]), 0, { ean: 0, sku: 1, quantity: 2 })
    assert.deepEqual([rows[0].ean, rows[0].sku, rows[0].quantity], ['0890123456789', '007', '10'])
    assert.match(rows[1].eanIssue ?? '', /scientific notation/)
  })
  it('formulas are not evaluated (only a cached value is read)', async () => {
    const ws = XLSX.utils.aoa_to_sheet([['SKU', 'Qty'], ['A', 1]])
    ws.B2 = { t: 'n', v: 7, f: 'HYPERLINK("http://example.invalid")' }
    const wb0 = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb0, ws, 'S')
    const wb = await parseWorkbookCells(XLSX.write(wb0, { bookType: 'xlsx', type: 'array' }) as ArrayBuffer, { csv: false })
    assert.deepEqual(wb.cells('S')[1].map((c) => c.value), ['A', 7])
  })
  it('sample template: EAN / SKU / Quantity, EAN and SKU written as text, instructions say either identifier and Quantity are required', () => {
    assert.deepEqual(SO_IMPORT_TEMPLATE_ROWS[0], ['EAN', 'SKU', 'Quantity'])
    assert.ok(SO_IMPORT_TEMPLATE_ROWS.slice(1).every((r) => typeof r[0] === 'string' && typeof r[1] === 'string'))
    assert.match(SO_IMPORT_TEMPLATE_INSTRUCTIONS.flat().join(' '), /Either EAN or SKU is required.*Quantity is mandatory/s)
    assert.match(read('src/features/sales/so-excel-import-dialog.tsx'), /textColumns: \[0, 1\]/)
  })
})

describe('wiring, permissions and safety', () => {
  const list = read('src/pages/sales/sales-orders-page.tsx')
  const entry = read('src/pages/sales/sales-order-entry-page.tsx')
  const dialog = read('src/features/sales/so-excel-import-dialog.tsx')
  it('Sales Orders list: Import from Excel immediately before New sales order, only with sales_orders.create; opens the new order', () => {
    const i = list.indexOf('data-testid="so-list-import-excel"')
    assert.ok(i > 0 && i < list.indexOf('<Plus /> New sales order'))
    assert.match(list, /\{has\('sales_orders\.create'\) && <Button variant="outline" onClick=\{\(\) => setImporting\(true\)\}/)
    assert.ok(list.includes("navigate('/sales/orders/new', { state: { soImport: token } })"))
    assert.ok(dialog.includes('to="/sales/orders/import"'), 'the multi-order import is still reachable')
  })
  it('order form: Import from Excel immediately before New product, new orders with sales_orders.create only', () => {
    const i = entry.indexOf('data-testid="so-import-excel"')
    assert.ok(i > 0 && i < entry.indexOf('<PackagePlus /> New product'))
    assert.ok(entry.includes("{!so && has('sales_orders.create') && <Button"))
  })
  it('append keeps customer, header and manual lines; replace removes product lines only after confirmation', () => {
    assert.ok(entry.includes("const kept = mode === 'replace' ? ls.filter((l) => l.dispatched > 0) : ls.filter((l) => l.product || l.quantity.trim() || l.description.trim() || l.unitPrice.trim())"))
    assert.doesNotMatch(entry.slice(entry.indexOf('const addImported'), entry.indexOf('const update =')), /setCustomerId|setH\(/)
    assert.ok(dialog.includes("confirmLabel={mode === 'replace' && context === 'form' && existingLineCount > 0 ? 'Replace product lines' : 'Add products'}"))
  })
  it('nothing is saved by the import: no order RPC in the wizard; the form is saved with its own button and request key', () => {
    for (const src of [dialog, read('src/features/sales/so-excel-import-lookup.ts')]) {
      assert.doesNotMatch(src, /sales_order_v2_save|saveSalesOrderV2|requireSupabase|\.rpc\(|\.from\('/)
    }
    const svc = read('src/services/so-excel-import.ts')
    assert.doesNotMatch(svc, /\.(insert|update|upsert|delete)\(/)
    assert.equal(svc.match(/\.from\('[a-z_]+'\)\.select\(/g)?.length, svc.match(/\.from\(/g)?.length)
    assert.ok(entry.includes('so ? null : request.key)'))
  })
  it('the import is applied once (duplicate clicks and reloads do not add lines twice)', () => {
    const token = putSoImport({ lines: [], fileName: 'a.xlsx', combinedRows: 0, skippedRows: 0 })
    assert.ok(takeSoImport(token))
    assert.equal(takeSoImport(token), null)
    assert.equal(takeSoImport(undefined), null)
    assert.ok(dialog.includes('if (imported.current || built.lines.length === 0) return'))
  })
  it('read-only lookups under RLS (no service-role key; no new tables or migrations)', () => {
    const svc = read('src/services/so-excel-import.ts')
    assert.ok(svc.includes("rpc('check_product_identifiers'") && svc.includes(".from('products')") && svc.includes(".from('inventory_product_stock')"))
    assert.doesNotMatch(svc + dialog, /service_role|SERVICE_ROLE/)
  })
})
