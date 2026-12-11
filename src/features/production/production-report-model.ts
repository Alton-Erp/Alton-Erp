import { PdfReport, type PdfFonts, type PdfRowStyle, type TextRasterizer } from '../../lib/pdf-writer.ts'
import { buildXlsx, colName, type XRowCell, type XSheet } from '../../lib/xlsx-writer.ts'
import type { ProductionCategory, ProductionSnapshot, QuantityBasis } from '../../services/multi-po.ts'

const categoryNames: Record<ProductionCategory, string> = {
  MANUFACTURING: 'Manufacturing', ASSEMBLING: 'Assembling', OUTSOURCING: 'Outsourcing',
  TRADING: 'Direct purchase / trading', UNCLASSIFIED: 'Unclassified',
}
export const basisNames: Record<QuantityBasis, string> = {
  outstanding: 'Customer outstanding', open: 'ERP open fulfilment', net: 'Uncovered ERP demand',
  accepted: 'Accepted', ready: 'Ready to dispatch', cancelled: 'Cancelled',
}
export type ReportMode = ProductionCategory | 'COMBINED' | 'CHANGES'
export interface ReportOptions { mode: ReportMode; landscape: boolean; sort: 'collection' | 'sku'; fonts?: PdfFonts | null; rasterizer?: TextRasterizer | null }
interface ShopRow { sku: string; title: string; collection: string; ean: string; category: ProductionCategory; unit: string; quantity: number[] }
const sum = (values: number[]) => Math.round(values.reduce((a, n) => a + n, 0) * 1000) / 1000
const categories = Object.keys(categoryNames) as ProductionCategory[]

function totalRanges(column: string, positions: number[]) {
  const ranges: [number, number][] = []
  for (const position of positions) {
    const last = ranges.at(-1)
    if (last && last[1] + 1 === position) last[1] = position
    else ranges.push([position, position])
  }
  return ranges.map(([from, to]) => from === to ? `${column}${from}` : `${column}${from}:${column}${to}`)
}
const baseHeaders = ['Sr. No.', 'SKU', 'Product Name', 'Collection', 'EAN Code']

export function buildShopReport(snapshot: ProductionSnapshot, options: ReportOptions) {
  const source = snapshot.rows
  const orders = [...new Map(source.map((r) => [r.sales_order_id, r.po])).entries()].sort((a, b) => a[1].localeCompare(b[1]) || a[0].localeCompare(b[0]))
  const occurrences = orders.reduce((map, [, po]) => map.set(po, (map.get(po) ?? 0) + 1), new Map<string, number>())
  const headers = orders.map(([id, po]) => (occurrences.get(po) ?? 0) > 1 ? `${po} (${id.slice(0, 8)})` : po)
  const columns = new Map(orders.map(([id], index) => [id, index]))
  const products = new Map<string, ShopRow>()
  for (const line of source) {
    const qty = line[snapshot.basis] ?? 0
    if (qty <= 0 || (options.mode !== 'CHANGES' && options.mode !== 'COMBINED' && line.category !== options.mode)) continue
    const key = `${line.product_id}|${line.category}|${line.unit}`
    const row = products.get(key) ?? { sku: line.sku, title: line.product_name, collection: line.collection ?? '', ean: line.ean ?? '',
      category: line.category, unit: line.unit, quantity: headers.map(() => 0) }
    const col = columns.get(line.sales_order_id)!
    row.quantity[col] = sum([row.quantity[col], qty])
    products.set(key, row)
  }
  const sections = categories.flatMap((category) => {
    const rows = [...products.values()].filter((r) => r.category === category).sort((a, b) =>
      (options.sort === 'collection' ? a.collection.localeCompare(b.collection) : 0) || a.sku.localeCompare(b.sku))
    return rows.length || options.mode === category ? [{ category, rows }] : []
  })
  const units = [...new Set([...products.values()].map((r) => r.unit))]
  const missing = snapshot.basis === 'outstanding' ? source.filter((r) => r.outstanding === null).length : 0
  return { headers, sections, units, missing }
}

function subtotal(rows: ShopRow[], unit: string, count: number) {
  return Array.from({ length: count }, (_, n) => sum(rows.filter((r) => r.unit === unit).map((r) => r.quantity[n])))
}

export async function shopPdf(snapshot: ProductionSnapshot, options: ReportOptions): Promise<Uint8Array> {
  const report = new PdfReport({ title: options.mode === 'CHANGES' ? 'Production changes' : 'Production requirements',
    subtitle: `${basisNames[snapshot.basis]} · Revision ${snapshot.revision}`, generatedAt: snapshot.created_at,
    shopFloor: options.mode !== 'CHANGES', fonts: options.fonts, rasterizer: options.rasterizer, footer: 'ALTON ERP · Shop floor' })
  if (options.mode === 'CHANGES') {
    report.table({ columns: ['PO', 'SKU', 'Previous', 'Revised', 'Previously cancelled', 'Now cancelled'].map((label) => ({ label })),
      rows: snapshot.changes.map((r) => [r.po, r.sku, String(r.previous ?? '—'), String(r.updated ?? '—'), String(r.previous_cancelled ?? '—'), String(r.updated_cancelled ?? '—')]),
      landscape: options.landscape })
    return report.build()
  }
  const { headers, sections, units, missing } = buildShopReport(snapshot, options)
  const maxPoColumns = options.landscape ? 10 : 5
  const complete = sections.flatMap((section) => section.rows)
  for (let start = 0; start < Math.max(headers.length, 1); start += maxPoColumns) {
    const end = Math.min(headers.length, start + maxPoColumns)
    if (start) report.newPage(options.landscape)
    const lines: string[][] = []
    const styles: PdfRowStyle[] = []
    const str = (n: number) => n ? String(n) : ''
    let serial = 0
    for (const section of sections) {
      for (const row of section.rows) {
        const unit = units.length > 1 ? ` (${row.unit})` : ''
        lines.push([String(++serial), row.sku, row.title + unit, row.collection, row.ean, ...row.quantity.slice(start, end).map(str), str(sum(row.quantity))])
        styles.push(null)
      }
      for (const unit of units.filter((u) => section.rows.some((r) => r.unit === u))) {
        const totals = subtotal(section.rows, unit, headers.length)
        lines.push(['', '', `${categoryNames[section.category]} subtotal${units.length > 1 ? ` (${unit})` : ''}`, '', '', ...totals.slice(start, end).map(str), str(sum(totals))])
        styles.push('total')
      }
    }
    for (const unit of units) {
      const totals = subtotal(complete, unit, headers.length)
      lines.push(['', '', `Grand total${units.length > 1 ? ` (${unit})` : ''}`, '', '', ...totals.slice(start, end).map(str), str(sum(totals))])
      styles.push('total')
    }
    report.table({
      title: headers.length > maxPoColumns ? `PO columns ${start + 1}–${end} of ${headers.length} · Grand total includes all selected POs` : undefined,
      note: missing ? `${missing} source quantities are blank or unavailable.` : undefined,
      columns: [
        { label: baseHeaders[0], weight: 21, align: 'center' }, { label: baseHeaders[1], weight: 67.5 }, { label: baseHeaders[2], weight: 226 },
        { label: baseHeaders[3], weight: 47, align: 'center' }, { label: baseHeaders[4], weight: 60, align: 'center' },
        ...headers.slice(start, end).map((label, column) => ({ label: 'PO ' + String(start + column + 1).padStart(2, '0') + '\n' + label, weight: 27, align: 'center' as const })),
        { label: 'Grand\nTotal', weight: 28.8, align: 'center' },
      ], rows: lines, rowStyles: styles, landscape: options.landscape, fontSize: 7.68, grid: true,
    })
  }
  return report.build()
}

export async function shopWorkbook(snapshot: ProductionSnapshot, options: ReportOptions): Promise<Uint8Array> {
  const { headers, sections, units, missing } = buildShopReport(snapshot, options)
  const title = `${basisNames[snapshot.basis]} · Revision ${snapshot.revision} · ${snapshot.created_at}`
  const sheets: XSheet[] = []
  if (options.mode !== 'CHANGES') {
    const selections = options.mode === 'COMBINED' ? ['COMBINED', 'MANUFACTURING', 'ASSEMBLING', 'OUTSOURCING'] as const : [options.mode]
    for (const category of selections) {
      const rows: XRowCell[][] = [[{ v: 'Production requirements', s: 'title' }], [{ v: title, s: 'subtitle' }],
        [{ v: missing ? `${missing} source quantities are blank or unavailable.` : '', s: 'muted' }],
        [...baseHeaders, ...headers, 'Grand total'].map((v) => ({ v, s: 'header' }))]
      let serial = 0
      const positions = new Map<string, number[]>()
      const appendTotal = (name: string, refs: number[], selectedRows: ShopRow[], unit: string) => {
        const values = subtotal(selectedRows, unit, headers.length)
        rows.push([null, null, { v: name, s: 'total_label' }, null, null, ...[...values, sum(values)].map((v, index) => ({
          v, s: 'total_qty' as const, sum: totalRanges(colName(index + 5), refs),
        }))])
      }
      for (const section of sections.filter((s) => category === 'COMBINED' || s.category === category)) {
        const segment = new Map<string, number[]>()
        for (const row of [...section.rows].sort((a, b) => a.unit.localeCompare(b.unit))) {
          const position = rows.length + 1
          segment.set(row.unit, [...(segment.get(row.unit) ?? []), position])
          positions.set(row.unit, [...(positions.get(row.unit) ?? []), position])
          rows.push([++serial, { v: row.sku, s: 'code' }, { v: row.title + (units.length > 1 ? ` (${row.unit})` : ''), s: 'text' },
            { v: row.collection, s: 'text' }, { v: row.ean, s: 'code' },
            ...row.quantity.map((v) => v || null),
            { v: sum(row.quantity), s: 'qty', sum: headers.length ? [`F${position}:${colName(4 + headers.length)}${position}`] : [] }])
        }
        for (const [unit, refs] of segment) appendTotal(`${categoryNames[section.category]} subtotal${units.length > 1 ? ` (${unit})` : ''}`, refs, section.rows, unit)
      }
      const selectedRows = sections.filter((s) => category === 'COMBINED' || s.category === category).flatMap((s) => s.rows)
      for (const [unit, refs] of positions) appendTotal(`Grand total${units.length > 1 ? ` (${unit})` : ''}`, refs, selectedRows, unit)
      sheets.push({ name: category === 'COMBINED' ? 'Combined' : categoryNames[category], rows,
        widths: [10, 25, 54, 22, 20, ...headers.map(() => 16), 16], freezeRows: 4,
        autoFilter: { headerRow: 3, lastRow: rows.length - 1, columns: baseHeaders.length + headers.length + 1 }, landscape: options.landscape })
    }
  }
  if (options.mode === 'CHANGES' || (options.mode === 'COMBINED' && snapshot.changes.length)) {
    sheets.push({ name: 'Revision changes', rows: [[{ v: title, s: 'title' }],
      ['PO', 'SKU', 'Previous', 'Revised', 'Previously cancelled', 'Now cancelled'].map((v) => ({ v, s: 'header' })),
      ...snapshot.changes.map((r) => [{ v: r.po, s: 'code' as const }, { v: r.sku, s: 'code' as const }, r.previous, r.updated, r.previous_cancelled, r.updated_cancelled])],
      widths: [20, 25, 14, 14, 21, 18], freezeRows: 2 })
  }
  return buildXlsx(sheets, { title: 'ALTON production requirements', author: 'ALTON ERP' })
}
