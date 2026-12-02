// Excel import into ONE sales order form (the "Import from Excel" wizard on the Sales Orders list and on the
// New Sales Order page). Pure TypeScript with relative imports (no React, no path aliases) so it can be
// unit-tested with Node.
//
// Nothing here writes to the database: the wizard only fills the existing New Sales Order form, which is
// saved by its own Save button (private.so_v2_price recalculates and validates every line again).
//
// Not the same as the multi-order import (/sales/orders/import, parseSalesSheet in sales-v2-model.ts), which
// creates complete orders on the server and is unchanged.
import { isWholeUnit, parseUnitQty } from '../inventory/whole-units.ts'
import { priceLine } from './sales-v2-model.ts'

/** Configurable limits. */
export const SO_IMPORT_LIMITS = {
  /** Largest accepted file. */
  maxFileMb: 10,
  /** Most data rows (blank rows not counted). */
  maxRows: 5000,
  /** Rows per page in the review table. */
  pageSize: 50,
}
export const SO_IMPORT_EXTENSIONS = ['.xlsx', '.xls', '.csv']

// ---------------------------------------------------------------------------
// Sheet cells and columns
// ---------------------------------------------------------------------------

/** One cell as read from the workbook: the displayed text and the stored value (numbers stay numbers). */
export interface SheetCell {
  text: string
  value: string | number | boolean | null
}

export type ImportField = 'ean' | 'sku' | 'quantity'
export const IMPORT_FIELD_LABELS: Record<ImportField, string> = { ean: 'Product EAN / Barcode', sku: 'Product SKU', quantity: 'Quantity' }

/** Header names recognised automatically (compared lower-case, punctuation and spaces ignored). */
export const FIELD_ALIASES: Record<ImportField, string[]> = {
  ean: ['ean', 'ean code', 'ean13', 'ean 13', 'barcode', 'bar code', 'gtin', 'product barcode', 'product ean', 'ean no', 'ean number', 'barcode no'],
  sku: ['sku', 'sku code', 'item code', 'product code', 'material code', 'article number', 'article no', 'product sku', 'sku no', 'sku number'],
  quantity: ['qty', 'quantity', 'order qty', 'order quantity', 'required quantity', 'required qty', 'units', 'qty ordered', 'ordered qty', 'ordered quantity'],
}

const normHeader = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
const ALIAS_LOOKUP = new Map<string, ImportField>()
for (const f of Object.keys(FIELD_ALIASES) as ImportField[]) for (const a of FIELD_ALIASES[f]) ALIAS_LOOKUP.set(normHeader(a), f)

/** The field a header name stands for, or null. */
export const aliasField = (header: string): ImportField | null => ALIAS_LOOKUP.get(normHeader(header)) ?? null

const cellText = (c: SheetCell | undefined) => (c ? c.text.trim() : '')
const isBlankRow = (r: SheetCell[] | undefined) => !r || r.every((c) => cellText(c) === '' && (c.value === null || c.value === ''))

export function columnLetter(index: number): string {
  let n = index + 1
  let s = ''
  while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26) }
  return s
}

/**
 * The header row: among the first 20 rows, the one naming most of the known fields (the first such row);
 * without any known name, the first non-blank row. -1 when the sheet is empty.
 */
export function detectHeaderRow(rows: SheetCell[][]): number {
  let best = -1
  let bestScore = 0
  for (let i = 0; i < Math.min(rows.length, 20); i++) {
    const fields = new Set((rows[i] ?? []).map((c) => aliasField(cellText(c))).filter(Boolean))
    if (fields.size > bestScore) { best = i; bestScore = fields.size }
  }
  if (best >= 0) return best
  return rows.findIndex((r) => !isBlankRow(r))
}

export interface SheetColumn {
  index: number
  /** What the dropdowns show: the header text (with its column letter when blank or repeated). */
  label: string
  header: string
}

export function sheetColumns(rows: SheetCell[][], headerRow: number): SheetColumn[] {
  if (headerRow < 0) return []
  const width = rows.slice(headerRow).reduce((w, r) => Math.max(w, r?.length ?? 0), 0)
  const headers = Array.from({ length: width }, (_, i) => cellText(rows[headerRow]?.[i]))
  const seen = new Map<string, number>()
  for (const h of headers) if (h) seen.set(h.toLowerCase(), (seen.get(h.toLowerCase()) ?? 0) + 1)
  return headers.map((h, index) => ({
    index, header: h,
    label: !h ? `Column ${columnLetter(index)} (no header)` : (seen.get(h.toLowerCase()) ?? 0) > 1 ? `${h} (column ${columnLetter(index)})` : h,
  })).filter((c) => c.header || rows.slice(headerRow + 1).some((r) => cellText(r?.[c.index]) !== ''))
}

export type ColumnMapping = Record<ImportField, number | null>

/** Suggested mapping from the header names; a column is used for one field at most. */
export function suggestMapping(columns: SheetColumn[]): ColumnMapping {
  const m: ColumnMapping = { ean: null, sku: null, quantity: null }
  for (const c of columns) {
    const f = aliasField(c.header)
    if (f && m[f] === null) m[f] = c.index
  }
  return m
}

/** Problems with a mapping (empty = ready to search). */
export function mappingProblems(m: ColumnMapping): string[] {
  const out: string[] = []
  if (m.ean === null && m.sku === null) out.push('Map the EAN / Barcode column, the SKU column, or both.')
  if (m.quantity === null) out.push('Map the Quantity column.')
  const used = [m.ean, m.sku, m.quantity].filter((v): v is number => v !== null)
  if (new Set(used).size !== used.length) out.push('Each ERP field needs its own Excel column.')
  return out
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

export interface ImportRow {
  /** Stable key (the Excel row number). */
  key: string
  /** Row number as shown in Excel. */
  rowNumber: number
  ean: string
  sku: string
  quantity: string
  /** Why the EAN / SKU cannot be used as typed (changed by Excel); the row needs a manual correction. */
  eanIssue: string | null
  skuIssue: string | null
  /** Excel stored the identifier as a number (leading zeros could have been dropped before the file reached us). */
  eanFromNumber: boolean
  skuFromNumber: boolean
}

// Zero-width characters, BOM and non-breaking spaces copied from other systems.
const INVISIBLE = /[​-‍﻿   ]/g
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001F\u007F]/g
const SCIENTIFIC = /^[+-]?\d+(\.\d+)?e[+-]?\d+$/i
const MAX_ID_LENGTH = 100

/**
 * An identifier exactly as written: text is kept as text (leading zeros stay), whole numbers are written
 * out in full. A value Excel has already changed (scientific notation, rounded, decimals) is flagged for
 * correction instead of being guessed.
 */
export function readIdentifier(cell: SheetCell | undefined): { value: string; issue: string | null; fromNumber: boolean } {
  if (!cell) return { value: '', issue: null, fromNumber: false }
  if (typeof cell.value === 'number') {
    const v = cell.value
    if (Number.isSafeInteger(v) && v >= 0) return { value: String(v), issue: null, fromNumber: true }
    return { value: cellText(cell), issue: 'Excel changed this code (it was stored as a rounded or scientific number). Type the full code as text.', fromNumber: true }
  }
  const t = cell.text.replace(INVISIBLE, ' ').replace(CONTROL, '').trim()
  if (!t) return { value: '', issue: null, fromNumber: false }
  if (SCIENTIFIC.test(t)) return { value: t, issue: `"${t}" is in scientific notation: Excel changed this code. Type the full code as text.`, fromNumber: false }
  if (t.length > MAX_ID_LENGTH) return { value: t.slice(0, MAX_ID_LENGTH), issue: `The code is longer than ${MAX_ID_LENGTH} characters.`, fromNumber: false }
  return { value: t, issue: null, fromNumber: false }
}

/** A quantity as text: numbers as stored, thousands separators ("1,000" / "1,00,000") removed. */
export function readQuantity(cell: SheetCell | undefined): string {
  if (!cell) return ''
  if (typeof cell.value === 'number') return Number.isFinite(cell.value) ? String(cell.value) : cellText(cell)
  const t = cell.text.replace(INVISIBLE, '').trim()
  return /^-?\d{1,3}(,\d{2,3})+(\.\d+)?$/.test(t) ? t.replace(/,/g, '') : t
}

/** Data rows below the header (completely blank rows ignored). */
export function extractRows(rows: SheetCell[][], headerRow: number, m: ColumnMapping): ImportRow[] {
  const out: ImportRow[] = []
  for (let i = headerRow + 1; i < rows.length; i++) {
    const r = rows[i]
    if (isBlankRow(r)) continue
    const ean = m.ean === null ? { value: '', issue: null, fromNumber: false } : readIdentifier(r[m.ean])
    const sku = m.sku === null ? { value: '', issue: null, fromNumber: false } : readIdentifier(r[m.sku])
    const quantity = m.quantity === null ? '' : readQuantity(r[m.quantity])
    // A row with something only in unmapped columns (a note, a total line) is still listed, so nothing is dropped silently.
    out.push({ key: String(i + 1), rowNumber: i + 1, ean: ean.value, sku: sku.value, quantity, eanIssue: ean.issue, skuIssue: sku.issue,
      eanFromNumber: ean.fromNumber, skuFromNumber: sku.fromNumber })
  }
  return out
}

/** Non-blank rows below the header (for "rows detected"). */
export const countDataRows = (rows: SheetCell[][], headerRow: number) => rows.slice(headerRow + 1).filter((r) => !isBlankRow(r)).length

/** Why a quantity cannot be used (null = fine). With the product's unit, whole-piece units need whole numbers. */
export function quantityProblem(text: string, unit: string | null): string | null {
  const v = text.trim()
  if (!v) return 'Quantity is empty.'
  if (!/^[+-]?\d+(\.\d+)?$/.test(v)) return `Quantity "${v.slice(0, 30)}" is not a number.`
  const n = Number(v)
  if (n === 0) return 'Quantity must be greater than zero.'
  if (n < 0) return 'Quantity cannot be negative.'
  if (n >= 1e11) return 'Quantity is too large.'
  if (unit && parseUnitQty(v.replace(/^\+/, ''), unit) === null) {
    return isWholeUnit(unit) ? `${unit.toUpperCase()} is counted in whole pieces.` : 'Use at most 3 decimals.'
  }
  return null
}

// ---------------------------------------------------------------------------
// Product Master matching
// ---------------------------------------------------------------------------

export interface ProductInfo {
  id: string
  sku: string
  name: string
  description: string | null
  ean: string | null
  barcode: string | null
  hsn: string | null
  unit: string
  /** Product Master selling price (the same default the order form uses). */
  price: number | null
  gstRate: number | null
  active: boolean
  archived: boolean
  /** Available stock (storage on hand minus reserved); null when not known. */
  available: number | null
  trackBatches: boolean
  trackExpiry: boolean
}

/** What the batch lookups found. Keys: SKU lower-case; EAN / barcode exactly as written. */
export interface LookupState {
  bySku: Map<string, string[]>
  byCode: Map<string, string[]>
  products: Map<string, ProductInfo>
  /** Identifiers already searched (so "retry" only asks for new ones). */
  searchedSkus: Set<string>
  searchedCodes: Set<string>
}
export const emptyLookup = (): LookupState => ({ bySku: new Map(), byCode: new Map(), products: new Map(), searchedSkus: new Set(), searchedCodes: new Set() })

export type RowTag = 'MATCHED' | 'NOT_FOUND' | 'INVALID_QTY' | 'CONFLICT' | 'DUPLICATE' | 'INSUFFICIENT_STOCK' | 'REVIEW'
export const ROW_TAG_META: Record<RowTag, { label: string; tone: 'success' | 'danger' | 'warning' }> = {
  MATCHED: { label: 'Matched', tone: 'success' },
  NOT_FOUND: { label: 'Product not found', tone: 'danger' },
  INVALID_QTY: { label: 'Invalid quantity', tone: 'danger' },
  CONFLICT: { label: 'Identifier conflict', tone: 'danger' },
  DUPLICATE: { label: 'Duplicate product', tone: 'warning' },
  INSUFFICIENT_STOCK: { label: 'Insufficient stock', tone: 'warning' },
  REVIEW: { label: 'Requires review', tone: 'warning' },
}

/** User decisions on a row in the review step. */
export interface RowOverride {
  /** Product chosen by the user (a suggested candidate or the product search). */
  productId?: string
}

export interface ClassifiedRow {
  row: ImportRow
  /** Product confirmed for the row (null = not importable until fixed). */
  product: ProductInfo | null
  /** Products the user can choose from (conflict / ambiguous / one identifier not matching). */
  candidates: ProductInfo[]
  matchedBy: 'EAN' | 'SKU' | 'EAN_SKU' | 'MANUAL' | null
  /** Display order: the first tag is the row status. */
  tags: RowTag[]
  messages: string[]
  /** Can be added to the order (a confirmed, active product and a valid quantity). Warnings do not block. */
  importable: boolean
  quantityValue: number | null
  /** Rows (Excel numbers) with the same product, for duplicates. */
  duplicateOf: number[]
  pricing: ReturnType<typeof priceLine> | null
}

const unique = (ids: string[]) => [...new Set(ids)]

/** Identity of a single row (before duplicates and stock, which depend on the other rows). */
function identify(row: ImportRow, lookup: LookupState, override: RowOverride | undefined) {
  const get = (id: string) => lookup.products.get(id)
  const known = (ids: string[]) => ids.map(get).filter((p): p is ProductInfo => Boolean(p))
  const messages: string[] = []
  if (override?.productId && get(override.productId)) {
    return { product: get(override.productId)!, candidates: [] as ProductInfo[], matchedBy: 'MANUAL' as const, tag: null as RowTag | null, messages: ['Product selected manually.'] }
  }
  const eanUsable = Boolean(row.ean) && !row.eanIssue
  const skuUsable = Boolean(row.sku) && !row.skuIssue
  const eanIds = eanUsable ? unique(lookup.byCode.get(row.ean) ?? []) : []
  const skuIds = skuUsable ? unique(lookup.bySku.get(row.sku.toLowerCase()) ?? []) : []
  const lost = (fromNumber: boolean) => (fromNumber ? ' Excel stored it as a number: if the code starts with 0, the zeros were lost — type it as text.' : '')
  if (row.eanIssue) messages.push(`EAN: ${row.eanIssue}`)
  if (row.skuIssue) messages.push(`SKU: ${row.skuIssue}`)

  if (!row.ean && !row.sku) return { product: null, candidates: [], matchedBy: null, tag: 'NOT_FOUND' as RowTag, messages: ['No EAN or SKU in this row.'] }
  // An identifier Excel changed: never guessed. The other identifier may suggest the product, for the user to confirm.
  if (row.eanIssue || row.skuIssue) {
    const other = row.eanIssue ? skuIds : eanIds
    return { product: null, candidates: known(other), matchedBy: null, tag: 'REVIEW' as RowTag, messages: [...messages, ...(other.length === 1 ? ['Check the suggested product and confirm it.'] : [])] }
  }
  if (eanUsable && skuUsable) {
    const both = eanIds.filter((id) => skuIds.includes(id))
    if (both.length === 1) {
      return { product: get(both[0]) ?? null, candidates: [], matchedBy: 'EAN_SKU' as const, tag: null, messages: eanIds.length > 1 ? [`EAN ${row.ean} is used by ${eanIds.length} products; the SKU identifies which.`] : [] }
    }
    if (eanIds.length >= 1 && skuIds.length >= 1) {
      const e = known(eanIds), s = known(skuIds)
      return { product: null, candidates: [...e, ...s.filter((p) => !eanIds.includes(p.id))], matchedBy: null, tag: 'CONFLICT' as RowTag,
        messages: [`EAN ${row.ean} belongs to ${e.map((p) => p.sku).join(', ')}, but SKU ${row.sku} is ${s.map((p) => p.sku).join(', ')}. Choose the right product or correct the file.`] }
    }
    if (eanIds.length === 0 && skuIds.length === 0) {
      return { product: null, candidates: [], matchedBy: null, tag: 'NOT_FOUND' as RowTag, messages: [`Neither EAN ${row.ean} nor SKU ${row.sku} is in the Product Master.${lost(row.eanFromNumber || row.skuFromNumber)}`] }
    }
    // Only one identifier matched: the product is suggested, not chosen.
    const found = known(eanIds.length ? eanIds : skuIds)
    const which = eanIds.length ? `EAN ${row.ean} matches ${found.map((p) => p.sku).join(', ')}, but SKU ${row.sku} was not found.`
      : `SKU ${row.sku} matches ${found[0]?.sku ?? ''}, but EAN ${row.ean} was not found.${lost(row.eanFromNumber)}`
    return { product: null, candidates: found, matchedBy: null, tag: 'REVIEW' as RowTag, messages: [`${which} Confirm the product or correct the file.`] }
  }
  const ids = eanUsable ? eanIds : skuIds
  const label = eanUsable ? `EAN ${row.ean}` : `SKU ${row.sku}`
  if (ids.length === 0) return { product: null, candidates: [], matchedBy: null, tag: 'NOT_FOUND' as RowTag, messages: [`${label} is not in the Product Master.${lost(eanUsable ? row.eanFromNumber : row.skuFromNumber)}`] }
  if (ids.length > 1) {
    return { product: null, candidates: known(ids), matchedBy: null, tag: 'REVIEW' as RowTag, messages: [`${label} matches ${ids.length} products (${known(ids).map((p) => p.sku).join(', ')}). Choose one.`] }
  }
  return { product: get(ids[0]) ?? null, candidates: [], matchedBy: (eanUsable ? 'EAN' : 'SKU') as 'EAN' | 'SKU', tag: null, messages: [] }
}

const qtyMilli = (n: number) => Math.round(n * 1000)

/** Every row's status, messages and price preview. Duplicates and stock are judged across the importable rows. */
export function classifyRows(rows: ImportRow[], lookup: LookupState, overrides: Record<string, RowOverride> = {}): ClassifiedRow[] {
  const out: ClassifiedRow[] = rows.map((row) => {
    const id = identify(row, lookup, overrides[row.key])
    const tags: RowTag[] = []
    const messages = [...id.messages]
    let product = id.product
    if (id.tag) tags.push(id.tag)
    if (product && (!product.active || product.archived)) {
      messages.push(`${product.sku} is ${product.archived ? 'archived' : 'inactive'} in the Product Master: choose another product or remove the row.`)
      tags.push('REVIEW')
      product = null
    }
    const qProblem = quantityProblem(row.quantity, product?.unit ?? id.product?.unit ?? null)
    if (qProblem) { tags.push('INVALID_QTY'); messages.push(qProblem) }
    const importable = Boolean(product) && !qProblem
    const quantityValue = qProblem ? null : Number(row.quantity)
    if (importable && product && product.price === null) messages.push('No selling price in the Product Master: enter the price on the order.')
    return {
      row, product, candidates: id.candidates, matchedBy: product ? id.matchedBy : null, tags, messages, importable, quantityValue, duplicateOf: [],
      pricing: importable && product ? priceLine({ quantity: quantityValue!, unitPrice: product.price, discountPercent: null, discountAmount: null, gstRate: product.gstRate }) : null,
    }
  })
  // Duplicates: the same Product Master product in several importable rows.
  const byProduct = new Map<string, ClassifiedRow[]>()
  for (const c of out) if (c.importable && c.product) byProduct.set(c.product.id, [...(byProduct.get(c.product.id) ?? []), c])
  for (const group of byProduct.values()) {
    const p = group[0].product!
    const totalMilli = group.reduce((s, c) => s + qtyMilli(c.quantityValue ?? 0), 0)
    if (group.length > 1) {
      for (const c of group) {
        c.duplicateOf = group.filter((x) => x !== c).map((x) => x.row.rowNumber)
        c.tags.push('DUPLICATE')
        c.messages.push(`${p.sku} is also in row${c.duplicateOf.length > 1 ? 's' : ''} ${c.duplicateOf.join(', ')}.`)
      }
    }
    if (p.available !== null && totalMilli > qtyMilli(p.available)) {
      for (const c of group) {
        c.tags.push('INSUFFICIENT_STOCK')
        c.messages.push(`Only ${p.available} ${p.unit} available${group.length > 1 ? ` for ${totalMilli / 1000} ${p.unit} in all its rows` : ''}. The order can still be saved; stock rules apply when it is saved.`)
      }
    }
  }
  for (const c of out) if (c.importable) c.tags.unshift('MATCHED')
  return out
}

export interface ImportSummary {
  total: number
  matched: number
  notFound: number
  duplicates: number
  invalidQty: number
  conflicts: number
  review: number
  stockWarnings: number
  /** Rows that cannot be imported yet. */
  blocking: number
}

export function summarize(rows: ClassifiedRow[]): ImportSummary {
  const has = (t: RowTag) => rows.filter((r) => r.tags.includes(t)).length
  return {
    total: rows.length, matched: rows.filter((r) => r.importable).length, notFound: has('NOT_FOUND'), duplicates: has('DUPLICATE'), invalidQty: has('INVALID_QTY'),
    conflicts: has('CONFLICT'), review: has('REVIEW'), stockWarnings: has('INSUFFICIENT_STOCK'), blocking: rows.filter((r) => !r.importable).length,
  }
}

/** Search box: Excel row number, EAN, SKU or product name (every word). */
export function rowMatchesSearch(r: ClassifiedRow, term: string): boolean {
  const words = term.toLowerCase().split(/\s+/).filter(Boolean)
  if (!words.length) return true
  const hay = [String(r.row.rowNumber), r.row.ean, r.row.sku, r.product?.sku ?? '', r.product?.name ?? '', ...r.candidates.map((c) => c.sku)].join(' ').toLowerCase()
  return words.every((w) => hay.includes(w))
}

// ---------------------------------------------------------------------------
// Lines for the order form
// ---------------------------------------------------------------------------

export type DuplicateMode = 'combine' | 'separate'

export interface ImportedLine {
  product: ProductInfo
  /** Quantity as text, as the order form keeps it. */
  quantity: string
  /** Excel rows that make up this line. */
  sourceRows: number[]
}

/** Attributes that must be identical for duplicate rows to become one line (price, tax, unit). */
const lineKey = (p: ProductInfo) => [p.id, p.price ?? '', p.gstRate ?? '', p.unit].join('|')

/**
 * The order lines from the importable rows. "combine" sums the quantities of rows with the same product when
 * the price, GST rate and unit are identical (anything else stays a separate line); "separate" keeps one line
 * per row. Quantities are summed in thousandths, never as floating-point.
 */
export function buildImportLines(rows: ClassifiedRow[], mode: DuplicateMode): { lines: ImportedLine[]; combinedRows: number } {
  const ok = rows.filter((r) => r.importable && r.product)
  if (mode === 'separate') return { lines: ok.map((r) => ({ product: r.product!, quantity: r.row.quantity.trim().replace(/^\+/, ''), sourceRows: [r.row.rowNumber] })), combinedRows: 0 }
  const groups = new Map<string, { product: ProductInfo; milli: number; sourceRows: number[] }>()
  for (const r of ok) {
    const k = lineKey(r.product!)
    const g = groups.get(k)
    if (g) { g.milli += qtyMilli(r.quantityValue!); g.sourceRows.push(r.row.rowNumber) }
    else groups.set(k, { product: r.product!, milli: qtyMilli(r.quantityValue!), sourceRows: [r.row.rowNumber] })
  }
  const lines = [...groups.values()].map((g) => ({ product: g.product, quantity: formatMilli(g.milli), sourceRows: g.sourceRows }))
  return { lines, combinedRows: ok.length - lines.length }
}

const formatMilli = (m: number) => (m % 1000 === 0 ? String(m / 1000) : (m / 1000).toFixed(3).replace(/0+$/, ''))

/** Total quantity per unit, e.g. "340 PCS · 12.5 KG". */
export function totalQuantityLabel(lines: ImportedLine[]): string {
  const byUnit = new Map<string, number>()
  for (const l of lines) byUnit.set(l.product.unit, (byUnit.get(l.product.unit) ?? 0) + qtyMilli(Number(l.quantity)))
  return [...byUnit.entries()].map(([u, m]) => `${formatMilli(m).replace(/\B(?=(\d{3})+(?!\d))/g, ',')} ${u}`).join(' · ') || '0'
}

// ---------------------------------------------------------------------------
// Files to download
// ---------------------------------------------------------------------------

/** The rows that cannot be imported, with the reasons (for "Download error report"). */
export function errorReportRows(rows: ClassifiedRow[]): (string | number)[][] {
  const out: (string | number)[][] = [['Excel Row', 'EAN', 'SKU', 'Quantity', 'Status', 'Reason']]
  for (const r of rows) {
    if (r.importable) continue
    out.push([r.row.rowNumber, r.row.ean, r.row.sku, r.row.quantity, r.tags.map((t) => ROW_TAG_META[t].label).join(', '), r.messages.join(' ')])
  }
  return out
}

/** Sample template: EAN and SKU are text columns (illustrative values only). */
export const SO_IMPORT_TEMPLATE_ROWS: (string | number)[][] = [
  ['EAN', 'SKU', 'Quantity'],
  ['8901234567890', 'SAMPLE-SKU-001', 100],
  ['8901234567891', 'SAMPLE-SKU-002', 50],
  ['', 'SAMPLE-SKU-003', 25],
]
export const SO_IMPORT_TEMPLATE_INSTRUCTIONS: string[][] = [
  ['How to fill the sheet'],
  ['Either EAN or SKU is required on every row (both may be given; they must be the same product).'],
  ['Quantity is mandatory: greater than zero, whole numbers for pieces (PCS, NOS, SET, PAIR), at most 3 decimals otherwise.'],
  ['Keep the EAN and SKU columns formatted as Text so Excel does not drop leading zeros or show codes as 8.9E+12.'],
  ['Other columns and other column names are fine: you choose which column is which when importing.'],
  ['The sample values are illustrative only. Prices and GST come from the Product Master.'],
]
