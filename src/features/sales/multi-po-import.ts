import type { RawCell } from '../products/spreadsheet.ts'

export const PO_FIELDS = {
  po: ['PO', 'Customer PO', 'PO Number', 'Customer Reference'],
  vendor: ['Vendor', 'Vendor Code'],
  destination: ['Ship to location', 'Delivery Location', 'Destination'],
  asin: ['ASIN'],
  external_id: ['External Id'],
  external_id_type: ['External Id Type'],
  sku: ['Model Number', 'SKU', 'Product SKU'],
  ean: ['EAN', 'EAN Code'],
  title: ['Title', 'Product Name'],
  availability: ['Availability'],
  backordered: ['Backordered'],
  window_type: ['Window Type'],
  window_start: ['Window start'],
  window_end: ['Window end'],
  expected_date: ['Expected date', 'Expected Delivery Date'],
  requested: ['Quantity Requested', 'Requested Quantity'],
  accepted: ['Accepted quantity', 'Quantity Accepted', 'Quantity'],
  received: ['Quantity received', 'Received Quantity'],
  outstanding: ['Quantity Outstanding', 'Outstanding Quantity'],
  unit_cost: ['Unit Cost', 'Unit Price'],
  unit_currency: ['Unit Currency', 'Currency'],
  total_cost: ['Total cost', 'Line Total'],
  total_currency: ['Total Currency'],
  line_ref: ['PO Line ID', 'Source Line ID', 'Line Reference'],
} as const

export type PoField = keyof typeof PO_FIELDS
export type ColumnMap = Partial<Record<PoField, number>>
export type DateFormat = 'DMY' | 'MDY' | 'ISO'
export type OutstandingDecision = 'VERIFY' | 'DEFER' | 'EXCLUDE' | 'ZERO'
export type VerificationMethod = 'CUSTOMER_CONFIRMATION' | 'AMENDED_CUSTOMER_PO' | 'VERIFIED_CUSTOMER_PORTAL'
export interface OutstandingReview {
  decision: OutstandingDecision
  quantity: number | null
  reason: string
  verification_method?: VerificationMethod
  evidence_reference?: string
}
export interface ProductIdentityReview { product_id: string; reason: string }

export interface MultiPoRow {
  outstanding_review?: OutstandingReview
  identity_review?: ProductIdentityReview
  row_number: number
  po: string
  sku: string | null
  ean: string | null
  destination: string | null
  asin: string | null
  line_ref: string | null
  accepted: number | null
  received: number | null
  outstanding: number | null
  unit_cost: number | null
  expected_date: string | null
  raw: (string | null)[]
}
export interface ImportGroup { po: string; rows: MultiPoRow[]; errors: string[] }

const normalize = (s: string) => s.trim().toLowerCase().replace(/[\s_-]+/g, ' ')
const fields = Object.keys(PO_FIELDS) as PoField[]
const dateFields = ['window_start', 'window_end', 'expected_date'] as const
const quantityFields = ['requested', 'accepted', 'received', 'outstanding', 'unit_cost', 'total_cost'] as const
export const DEFAULT_DATE_FORMATS = { window_start: 'DMY', window_end: 'DMY', expected_date: 'MDY' } as const

export function detectPoColumns(header: RawCell[]): ColumnMap {
  const mapping: ColumnMap = {}
  fields.forEach((f) => {
    const indexes = header.flatMap((c, index) => PO_FIELDS[f].some((alias) => normalize(alias) === normalize(c.text)) ? [index] : [])
    if (indexes.length === 1) mapping[f] = indexes[0]
  })
  for (const [cost, currency] of [['unit_cost', 'unit_currency'], ['total_cost', 'total_currency']] as const) {
    const index = mapping[cost]
    if (index !== undefined && mapping[currency] === undefined && header[index + 1]?.text.trim() === '') mapping[currency] = index + 1
  }
  return mapping
}

function date(value: string | null, format: DateFormat): string | null {
  if (!value) return null
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  const local = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/.exec(value)
  if (!iso && (!local || format === 'ISO')) throw new Error('Invalid date for the selected format')
  const [y, m, d] = iso ? iso.slice(1).map(Number) : [+local![3], +local![format === 'DMY' ? 2 : 1], +local![format === 'DMY' ? 1 : 2]]
  const utc = new Date(Date.UTC(y, m - 1, d))
  if (y < 1900 || utc.getUTCFullYear() !== y || utc.getUTCMonth() !== m - 1 || utc.getUTCDate() !== d) throw new Error('Invalid calendar date')
  return utc.toISOString().slice(0, 10)
}

export function groupPoRows(cells: RawCell[][], headerRow: number, mapping: ColumnMap,
  formats: Record<(typeof dateFields)[number], DateFormat>): ImportGroup[] {
  const groups = new Map<string, ImportGroup>()
  cells.slice(headerRow + 1).forEach((row, i) => {
    if (!row.some((cell) => cell.text.trim())) return
    const number = headerRow + i + 2
    const cell = (f: PoField) => mapping[f] === undefined ? undefined : row[mapping[f]]
    const raw = (f: PoField) => cell(f)?.text.trim() || null
    const po = raw('po') ?? ''
    const key = po.toLowerCase()
    const group = groups.get(key) ?? { po, rows: [], errors: [] }
    groups.set(key, group)
    const errors = group.errors
    if (!po) errors.push(`Row ${number} · PO number is missing.`)
    if (typeof cell('po')?.value === 'number') errors.push(`Row ${number} · Check the PO number and format it as text.`)
    const id = raw('external_id')
    const kind = raw('external_id_type')?.toUpperCase()
    const externalSku = kind === 'SKU' ? id : null
    const sku = raw('sku') ?? externalSku
    const ean = raw('ean') ?? (kind === 'EAN' ? id : null)
    if (externalSku && sku && externalSku.toLowerCase() !== sku.toLowerCase()) errors.push(`Row ${number} · External SKU and model number disagree.`)
    if (raw('ean') && kind === 'EAN' && id && raw('ean') !== id) errors.push(`Row ${number} · The mapped EAN and External Id disagree.`)
    if (!sku && !ean) errors.push(`Row ${number} · Provide a SKU or EAN.`)
    if (ean && !/^\d{8}$|^\d{13}$/.test(ean)) errors.push(`Row ${number} · EAN must have 8 or 13 digits.`)
    const parsedDates = Object.fromEntries(dateFields.map((f) => {
      try { return [f, date(raw(f), formats[f])] }
      catch { errors.push(`Row ${number} · Invalid ${PO_FIELDS[f][0]}.`); return [f, null] }
    })) as Record<(typeof dateFields)[number], string | null>
    const quantities = Object.fromEntries(quantityFields.map((f) => {
      const value = cell(f)?.value
      const display = raw(f)
      const parsed = typeof value === 'number' ? value : display && /^\d+(?:\.\d+)?$/.test(display) ? Number(display) : null
      if ((parsed === null && (f === 'accepted' || display)) || (parsed !== null && (!Number.isFinite(parsed) || parsed < 0))) {
        errors.push(`Row ${number} · Invalid ${PO_FIELDS[f][0]}.`)
      }
      return [f, parsed]
    })) as Record<(typeof quantityFields)[number], number | null>
    group.rows.push({
      ...Object.fromEntries(fields.map((f) => [f, raw(f)])),
      ...parsedDates, ...quantities,
      row_number: number, po, sku, ean, destination: raw('destination'), asin: raw('asin'), line_ref: raw('line_ref'),
      raw: row.map((c) => c.text || null),
    })
  })
  return [...groups.values()]
}
