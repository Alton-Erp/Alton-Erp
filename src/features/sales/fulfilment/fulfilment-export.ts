// Fulfilment dashboard exports: the selected sections as tables, written as one Excel workbook (a sheet per section), CSV
// (one file, or a ZIP with one file per section) or a PDF report. Building the tables is pure; exporting never changes data.
import {
  LINE_STATUS_LABELS, PRIORITY_LABELS, SHORTAGE_CLASS_LABELS, cancellationRecords, daysLeft, expiryHistory, groupByProduct, kpis,
  type FulfilmentData, type LinePlan, type Plan,
} from './fulfilment-model.ts'
import { PdfReport, type PdfFonts, type PdfRowStyle, type TextRasterizer } from '../../../lib/pdf-writer.ts'
import { buildXlsx, colName, type XCell, type XConditional, type XRowCell, type XSheet, type XStyle } from '../../../lib/xlsx-writer.ts'
import { buildZip } from '../../../lib/zip.ts'

export type SectionId =
  | 'summary' | 'orders' | 'ordered' | 'reserved' | 'ready' | 'production' | 'manufacturing' | 'fg_availability' | 'bom_components'
  | 'shortages' | 'purchase' | 'incoming' | 'dispatches' | 'fulfilled' | 'outstanding' | 'cancelled' | 'expiry' | 'financial'
  | 'matrix' | 'breakdown' | 'consolidated_products' | 'consolidated_bom'

export const SECTIONS: { id: SectionId; label: string; sheet: string }[] = [
  { id: 'summary', label: 'Dashboard summary', sheet: 'Summary' },
  { id: 'orders', label: 'Sales order basic information', sheet: 'Sales Orders' },
  { id: 'ordered', label: 'Total ordered products', sheet: 'Ordered Products' },
  { id: 'reserved', label: 'Reserved inventory', sheet: 'Reserved Stock' },
  { id: 'ready', label: 'Ready-to-dispatch products', sheet: 'Ready to Dispatch' },
  { id: 'production', label: 'Active production orders', sheet: 'Production' },
  { id: 'manufacturing', label: 'Pending manufacturing requirements', sheet: 'Manufacturing Plan' },
  { id: 'fg_availability', label: 'Finished goods availability', sheet: 'FG Availability' },
  { id: 'bom_components', label: 'BOM component requirements', sheet: 'BOM Requirements' },
  { id: 'shortages', label: 'Material shortages', sheet: 'Material Shortages' },
  { id: 'purchase', label: 'Purchase requirements', sheet: 'Purchase Requirements' },
  { id: 'incoming', label: 'Incoming purchase orders', sheet: 'Incoming Purchases' },
  { id: 'dispatches', label: 'Dispatch history', sheet: 'Dispatch History' },
  { id: 'fulfilled', label: 'Fulfilled quantities', sheet: 'Fulfilled' },
  { id: 'outstanding', label: 'Outstanding quantities', sheet: 'Outstanding Orders' },
  { id: 'cancelled', label: 'Cancelled quantities', sheet: 'Cancellations' },
  { id: 'expiry', label: 'Expiry dates and statuses', sheet: 'Expiry Status' },
  { id: 'financial', label: 'Financial values excluding GST', sheet: 'Financial Summary' },
  { id: 'matrix', label: 'Product-wise fulfilment matrix', sheet: 'Product Fulfillment' },
  { id: 'breakdown', label: 'Individual sales order and PO breakdown', sheet: 'PO Breakdown' },
  { id: 'consolidated_products', label: 'Consolidated product requirements', sheet: 'Consolidated Products' },
  { id: 'consolidated_bom', label: 'Consolidated BOM requirements', sheet: 'Consolidated BOM' },
]

export type ColKind = 'text' | 'code' | 'qty' | 'est' | 'money' | 'date' | 'datetime' | 'pct' | 'int'
export interface ExportColumn { key: string; label: string; kind: ColKind; weight?: number }
export type Flag = 'shortage' | 'estimate' | 'total' | 'warning' | null
export interface ExportTable {
  id: SectionId
  title: string
  sheet: string
  note?: string
  columns: ExportColumn[]
  rows: Record<string, string | number | null>[]
  flags: Flag[]
  /** Columns highlighted red when > 0 (Excel conditional formatting). */
  alertColumns?: string[]
}

export type ExportScope = 'complete' | 'filtered' | 'products' | 'orders' | 'consolidated' | 'individual' | 'both'
export const SCOPE_LABELS: Record<ExportScope, string> = {
  complete: 'Complete dashboard',
  filtered: 'Current filtered data',
  products: 'Selected products',
  orders: 'Selected sales orders',
  consolidated: 'Consolidated report',
  individual: 'Individual order-wise report',
  both: 'Both consolidated and individual reports',
}

export interface ExportContext {
  data: FulfilmentData
  plan: Plan
  generatedAt: Date
  filters?: string[]
}

const sum = (xs: number[]) => Math.round(xs.reduce((s, x) => s + x, 0) * 1000) / 1000

/** Lines in the export after the scope (filtered lines, chosen products or orders). */
export function scopeLines(plan: Plan, scope: ExportScope, sel: { filteredLineIds?: string[]; productIds?: string[]; orderIds?: string[] } = {}): LinePlan[] {
  if (scope === 'filtered' && sel.filteredLineIds) return plan.lines.filter((l) => sel.filteredLineIds!.includes(l.line.id))
  if (scope === 'products' && sel.productIds?.length) return plan.lines.filter((l) => sel.productIds!.includes(l.line.product_id))
  if (scope === 'orders' && sel.orderIds?.length) return plan.lines.filter((l) => sel.orderIds!.includes(l.order.id))
  return plan.lines
}

/** Sections included for a scope: consolidated-only scopes drop the order-wise breakdown and vice versa. */
export function sectionsForScope(selected: SectionId[], scope: ExportScope): SectionId[] {
  if (scope === 'consolidated') return selected.filter((s) => s !== 'breakdown')
  if (scope === 'individual') return selected.filter((s) => s !== 'consolidated_products' && s !== 'consolidated_bom')
  return selected
}

function totalsRows(rows: Record<string, string | number | null>[], unitKey: string, qtyKeys: string[], label: string): Record<string, string | number | null>[] {
  const units = [...new Set(rows.map((r) => String(r[unitKey] ?? '')))].sort()
  return units.map((u) => {
    const t: Record<string, string | number | null> = { [unitKey]: u, __label: `${label} (${u || '—'})` }
    for (const k of qtyKeys) t[k] = sum(rows.filter((r) => String(r[unitKey] ?? '') === u).map((r) => Number(r[k] ?? 0)))
    return t
  })
}

function withTotals(t: Omit<ExportTable, 'flags'> & { flags?: Flag[] }, unitKey: string | null, qtyKeys: string[], moneyKeys: string[] = [], currencyKey = 'currency'): ExportTable {
  const flags = t.flags ?? t.rows.map(() => null)
  const extra: Record<string, string | number | null>[] = []
  if (unitKey && qtyKeys.length && t.rows.length) extra.push(...totalsRows(t.rows, unitKey, qtyKeys, 'Total'))
  if (moneyKeys.length && t.rows.length) {
    const curs = [...new Set(t.rows.map((r) => String(r[currencyKey] ?? 'INR')))].sort()
    for (const c of curs) {
      const row: Record<string, string | number | null> = { __label: `Total value (${c})`, [currencyKey]: c }
      for (const k of moneyKeys) row[k] = Math.round(t.rows.filter((r) => String(r[currencyKey] ?? 'INR') === c).reduce((s, r) => s + Number(r[k] ?? 0), 0) * 100) / 100
      extra.push(row)
    }
  }
  const first = t.columns[0].key
  for (const e of extra) { e[first] = e.__label; delete e.__label }
  return { ...t, rows: [...t.rows, ...extra], flags: [...flags, ...extra.map(() => 'total' as const)] }
}

/** Builds the tables for the chosen sections. */
export function buildTables(ctx: ExportContext, sections: SectionId[], lines: LinePlan[]): ExportTable[] {
  const { data, plan } = ctx
  const orderIds = new Set(lines.map((l) => l.order.id))
  const lineIds = new Set(lines.map((l) => l.line.id))
  const orders = data.orders.filter((o) => orderIds.has(o.id) || lines.length === 0)
  const sub: Plan = { ...plan, lines }
  const k = kpis(sub)
  const prodById = new Map(data.products.map((p) => [p.id, p]))
  const tables: ExportTable[] = []
  const so = (l: LinePlan) => l.order.sales_order_number
  const unitsText = (t: Record<string, number>) => Object.entries(t).map(([u, v]) => `${v} ${u}`).join(' · ') || '0'
  const money = (t: Record<string, number>) => Object.entries(t).map(([c, v]) => fmtCurrency(v, c)).join(' · ') || '0.00'

  for (const id of sections) {
    const meta = SECTIONS.find((s) => s.id === id)!
    const base = { id, title: meta.label, sheet: meta.sheet }
    switch (id) {
      case 'summary': {
        const rows: Record<string, string | number | null>[] = [
          ['Total ordered quantity', unitsText(k.ordered), 'Confirmed'], ['Fulfilled / dispatched', unitsText(k.fulfilled), 'Confirmed'],
          ['Cancelled', unitsText(k.cancelled), 'Confirmed'], ['Outstanding', unitsText(k.outstanding), 'Confirmed'],
          ['Reserved finished goods', unitsText(k.reserved), 'Confirmed'], ['Ready to dispatch (reserved)', unitsText(k.ready), 'Confirmed – overlaps reserved'],
          ['In production (linked orders)', unitsText(k.in_production), 'Confirmed'], ['Free finished goods (not reserved)', unitsText(k.free_stock), 'Estimate'],
          ['Open production not linked to an order', unitsText(k.unlinked_production), 'Estimate'],
          ['To be produced – materials available', unitsText(k.manufacturable), 'Estimate'], ['Shortage', unitsText(k.shortage), 'Estimate'],
          ['Not assessed (no access to the data)', unitsText(k.not_assessed), '—'],
          ['Fulfilment', k.fulfilment_pct === null ? '—' : `${k.fulfilment_pct}%`, 'Confirmed'],
          ['Original order value excl. GST', money(k.values.original), 'Confirmed'], ['Fulfilled value excl. GST', money(k.values.fulfilled), 'Confirmed'],
          ['Cancelled value excl. GST', money(k.values.cancelled), 'Confirmed'], ['Outstanding value excl. GST', money(k.values.outstanding), 'Confirmed'],
          ['Net order value excl. GST (after cancellations)', money(k.values.net), 'Confirmed'],
          ['Invoiced value excl. GST (posted)', data.invoices ? money(k.values.invoiced) : 'No access', 'Confirmed'],
        ].map(([metric, value, basis]) => ({ metric, value, basis }))
        tables.push({ ...base, columns: [{ key: 'metric', label: 'Metric', kind: 'text', weight: 2 }, { key: 'value', label: 'Value', kind: 'text', weight: 3 }, { key: 'basis', label: 'Basis', kind: 'text', weight: 1.5 }],
          rows, flags: rows.map((r) => (String(r.basis).startsWith('Estimate') ? 'estimate' : null)) })
        break
      }
      case 'orders': {
        const rows = orders.map((o) => ({
          _so_id: o.id, sales_order_number: o.sales_order_number, customer: o.customer_name, customer_code: o.customer_code, customer_po_number: o.customer_po_number,
          customer_po_date: o.customer_po_date, order_date: o.order_date, requested_delivery_date: o.requested_delivery_date, expiry_date: o.expiry_date,
          days_left: daysLeft(o.expiry_date, data.today), customer_po_expiry: o.customer_po_expiry_date, status: o.status, warehouse: o.warehouse_code, owner: o.owner_name, updated_at: o.updated_at,
          currency: o.currency, taxable_total: Number(o.taxable_total), grand_total: Number(o.grand_total),
        }))
        tables.push(withTotals({ ...base, columns: [
          { key: 'sales_order_number', label: 'Sales order', kind: 'code' }, { key: 'customer', label: 'Customer', kind: 'text', weight: 2 }, { key: 'customer_code', label: 'Customer code', kind: 'code' },
          { key: 'customer_po_number', label: 'Customer PO', kind: 'code' }, { key: 'customer_po_date', label: 'PO date', kind: 'date' }, { key: 'order_date', label: 'Order date', kind: 'date' },
          { key: 'requested_delivery_date', label: 'Expected delivery', kind: 'date' }, { key: 'expiry_date', label: 'Sales order expiry', kind: 'date' }, { key: 'days_left', label: 'Days to expiry', kind: 'int' },
          { key: 'customer_po_expiry', label: 'Customer PO expiry', kind: 'date' }, { key: 'status', label: 'Status', kind: 'text' }, { key: 'warehouse', label: 'Warehouse', kind: 'code' }, { key: 'owner', label: 'Owner', kind: 'text' },
          { key: 'updated_at', label: 'Last updated', kind: 'datetime' }, { key: 'currency', label: 'Currency', kind: 'code' },
          { key: 'taxable_total', label: 'Taxable (excl. GST, incl. charges)', kind: 'money' }, { key: 'grand_total', label: 'Total incl. GST', kind: 'money' },
        ], rows }, null, [], ['taxable_total', 'grand_total']))
        break
      }
      case 'ordered': {
        const rows = lines.map((l) => ({ sales_order: so(l), _so_id: l.order.id, _product_id: l.line.product_id, line_no: l.line.line_no, product: l.line.product_name, sku: l.line.sku, ean: prodById.get(l.line.product_id)?.ean ?? null,
          unit: l.line.unit, ordered: l.ordered, unit_price: Number(l.line.unit_price ?? 0), discount: l.values.discount, currency: l.values.currency, net: l.values.net }))
        tables.push(withTotals({ ...base, columns: [
          { key: 'sales_order', label: 'Sales order', kind: 'code' }, { key: 'line_no', label: 'Line', kind: 'int', weight: 0.5 }, { key: 'product', label: 'Product', kind: 'text', weight: 2.5 },
          { key: 'sku', label: 'SKU', kind: 'code' }, { key: 'ean', label: 'EAN', kind: 'code' }, { key: 'unit', label: 'UOM', kind: 'code', weight: 0.6 }, { key: 'ordered', label: 'Ordered', kind: 'qty' },
          { key: 'unit_price', label: 'Unit price', kind: 'money' }, { key: 'discount', label: 'Discount', kind: 'money' }, { key: 'currency', label: 'Currency', kind: 'code', weight: 0.6 },
          { key: 'net', label: 'Taxable value excl. GST', kind: 'money' },
        ], rows }, 'unit', ['ordered'], ['discount', 'net']))
        break
      }
      case 'reserved': {
        const rows = data.reservations.filter((r) => lineIds.has(r.line_id) && (r.status === 'ACTIVE' || r.status === 'PARTIALLY_FULFILLED')).map((r) => {
          const l = lines.find((x) => x.line.id === r.line_id)!
          return { sales_order: so(l), _so_id: l.order.id, _product_id: l.line.product_id, line_no: l.line.line_no, product: l.line.product_name, sku: l.line.sku, warehouse: r.warehouse_code ?? 'No access', location: r.location_code ?? 'No access',
            reservation: r.reservation_number, unit: l.line.unit, reserved: Number(r.remaining), reserved_at: r.reserved_at, status: r.status }
        })
        tables.push(withTotals({ ...base, note: 'Only this order\'s reservations (stock reserved for other orders is not included).', columns: [
          { key: 'sales_order', label: 'Sales order', kind: 'code' }, { key: 'line_no', label: 'Line', kind: 'int', weight: 0.5 }, { key: 'product', label: 'Product', kind: 'text', weight: 2 },
          { key: 'sku', label: 'SKU', kind: 'code' }, { key: 'warehouse', label: 'Warehouse', kind: 'code' }, { key: 'location', label: 'Location', kind: 'code' },
          { key: 'reservation', label: 'Reservation', kind: 'code' }, { key: 'unit', label: 'UOM', kind: 'code', weight: 0.6 }, { key: 'reserved', label: 'Reserved', kind: 'qty' },
          { key: 'reserved_at', label: 'Reserved on', kind: 'datetime' }, { key: 'status', label: 'Status', kind: 'text' },
        ], rows }, 'unit', ['reserved']))
        break
      }
      case 'ready': {
        const rows = lines.filter((l) => l.outstanding > 0).map((l) => {
          const fl = data.fulfilments.filter((f) => !['DISPATCHED', 'IN_TRANSIT', 'DELIVERED', 'PARTIALLY_DELIVERED', 'CANCELLED', 'DELIVERY_EXCEPTION'].includes(f.status) && f.lines.some((x) => x.line_id === l.line.id))
          return { sales_order: so(l), _so_id: l.order.id, _product_id: l.line.product_id, product: l.line.product_name, sku: l.line.sku, unit: l.line.unit, reserved: l.reserved, picked: Number(l.line.picked), packed: Number(l.line.packed),
            ready: l.ready_to_dispatch, pick_lists: fl.map((f) => `${f.fulfilment_number} (${f.status})`).join(', ') || null, warehouse: l.order.warehouse_code, pending: l.outstanding }
        })
        tables.push(withTotals({ ...base, note: 'Ready to dispatch = reserved finished goods (the V2 dispatch uses reservations directly). Reserved and ready overlap; they are never added together.', columns: [
          { key: 'sales_order', label: 'Sales order', kind: 'code' }, { key: 'product', label: 'Product', kind: 'text', weight: 2 }, { key: 'sku', label: 'SKU', kind: 'code' },
          { key: 'unit', label: 'UOM', kind: 'code', weight: 0.6 }, { key: 'reserved', label: 'Reserved', kind: 'qty' }, { key: 'picked', label: 'Picked', kind: 'qty' },
          { key: 'packed', label: 'Packed', kind: 'qty' }, { key: 'ready', label: 'Dispatch-ready', kind: 'qty' }, { key: 'pick_lists', label: 'Pick / packing lists', kind: 'text', weight: 1.6 },
          { key: 'warehouse', label: 'Warehouse', kind: 'code' }, { key: 'pending', label: 'Pending dispatch', kind: 'qty' },
        ], rows }, 'unit', ['reserved', 'picked', 'packed', 'ready', 'pending']))
        break
      }
      case 'production': {
        const list = (data.production ?? []).filter((o) => o.status !== 'CANCELLED' && (lineIds.has(o.sales_order_line_id ?? '') || (!o.sales_order_line_id && !o.sales_order_id && lines.some((l) => l.line.product_id === o.finished_product_id))))
        const rows = list.map((o) => {
          const l = lines.find((x) => x.line.id === o.sales_order_line_id)
          const remaining = Math.max(Number(o.planned_quantity) - Number(o.completed_quantity), 0)
          return { _prod_id: o.id, _product_id: o.finished_product_id, _so_id: l?.order.id ?? null, production_order: o.production_order_number, product: o.product_name, sku: o.sku, unit: o.unit, planned: Number(o.planned_quantity), completed: Number(o.completed_quantity),
            remaining: o.status === 'COMPLETED' ? 0 : remaining, allocation: l ? `${so(l)} line ${l.line.line_no}` : 'Not linked (estimate)', allocated: l ? (o.status === 'COMPLETED' ? 0 : remaining) : 0,
            status: o.status, start: o.actual_start_date ?? o.planned_start_date, target: o.target_completion_date,
            materials: ['MATERIALS_RESERVED', 'IN_PROGRESS', 'PARTIALLY_COMPLETED', 'COMPLETED'].includes(o.status) ? 'Reserved / issued' : 'Not yet reserved',
            delay: o.status !== 'COMPLETED' && o.target_completion_date && o.target_completion_date < data.today ? `Late (target ${o.target_completion_date})` : o.hold_reason ? `On hold: ${o.hold_reason}` : null }
        })
        tables.push(withTotals({ ...base, note: data.production ? 'Completed quantities are not counted again (they are already in stock, reserved or dispatched). Work orders are the production orders themselves in ALTON ERP.' : 'Production orders are not visible to you.',
          columns: [
            { key: 'production_order', label: 'Production order', kind: 'code' }, { key: 'product', label: 'Finished product', kind: 'text', weight: 2 }, { key: 'sku', label: 'SKU', kind: 'code' },
            { key: 'unit', label: 'UOM', kind: 'code', weight: 0.6 }, { key: 'planned', label: 'Planned', kind: 'qty' }, { key: 'completed', label: 'Completed', kind: 'qty' },
            { key: 'remaining', label: 'Remaining', kind: 'qty' }, { key: 'allocation', label: 'Allocated to', kind: 'text', weight: 1.4 }, { key: 'allocated', label: 'Allocated qty', kind: 'qty' },
            { key: 'status', label: 'Status', kind: 'text' }, { key: 'start', label: 'Start', kind: 'date' }, { key: 'target', label: 'Expected completion', kind: 'date' },
            { key: 'materials', label: 'Materials', kind: 'text' }, { key: 'delay', label: 'Delay', kind: 'text', weight: 1.3 },
          ], rows, flags: rows.map((r) => (r.allocation.startsWith('Not linked') ? 'estimate' : r.delay ? 'warning' : null)) }, 'unit', ['planned', 'completed', 'remaining', 'allocated']))
        break
      }
      case 'manufacturing': {
        const rows = lines.filter((l) => l.has_bom && (l.to_produce > 0 || l.allocated_production > 0)).map((l) => ({
          sales_order: so(l), _so_id: l.order.id, _product_id: l.line.product_id, product: l.line.product_name, sku: l.line.sku, unit: l.line.unit, outstanding: l.outstanding, fg: l.reserved + l.unreserved_stock,
          production: l.allocated_production + l.unallocated_production, still_to_make: l.to_produce, manufacturable: l.manufacturable, short: l.shortage,
          bom: l.bom ? `${l.bom.bom_code} v${l.bom.version}` : null, limiting: l.limiting_component,
        }))
        tables.push(withTotals({ ...base, note: 'Estimate: what can be made from components available now, shared once across all selected orders by the planning priority. Not a production allocation.', columns: [
          { key: 'sales_order', label: 'Sales order', kind: 'code' }, { key: 'product', label: 'Finished product', kind: 'text', weight: 2 }, { key: 'sku', label: 'SKU', kind: 'code' },
          { key: 'unit', label: 'UOM', kind: 'code', weight: 0.6 }, { key: 'outstanding', label: 'Outstanding', kind: 'qty' }, { key: 'fg', label: 'Finished goods cover', kind: 'qty' },
          { key: 'production', label: 'Production cover', kind: 'qty' }, { key: 'still_to_make', label: 'Still to manufacture', kind: 'qty' },
          { key: 'manufacturable', label: 'Manufacturable now (estimate)', kind: 'est' }, { key: 'short', label: 'Cannot be made', kind: 'qty' },
          { key: 'bom', label: 'BOM / revision', kind: 'code' }, { key: 'limiting', label: 'Limiting component', kind: 'code' },
        ], rows, alertColumns: ['short'] }, 'unit', ['outstanding', 'fg', 'production', 'still_to_make', 'manufacturable', 'short']))
        break
      }
      case 'fg_availability': {
        const rows = lines.filter((l) => l.outstanding > 0).map((l) => ({ sales_order: so(l), _so_id: l.order.id, _product_id: l.line.product_id, product: l.line.product_name, sku: l.line.sku, unit: l.line.unit, outstanding: l.outstanding,
          reserved: l.reserved, free_total: l.free_stock_total, free_used: l.unreserved_stock, warehouse: l.order.warehouse_code ?? 'Any',
          competing: l.competing?.unreserved ?? 0, competing_orders: l.competing?.orders ?? 0 }))
        tables.push(withTotals({ ...base, note: data.stock ? 'Free = on hand - reserved (all orders), storage locations only. "Used here" is a planning estimate: the share for this line after higher-priority selected lines. Open orders outside this selection that have no reservation may compete for the same stock (shown separately; nothing is reserved).' : 'Stock is not visible to you.', columns: [
          { key: 'sales_order', label: 'Sales order', kind: 'code' }, { key: 'product', label: 'Product', kind: 'text', weight: 2 }, { key: 'sku', label: 'SKU', kind: 'code' },
          { key: 'unit', label: 'UOM', kind: 'code', weight: 0.6 }, { key: 'outstanding', label: 'Outstanding', kind: 'qty' }, { key: 'reserved', label: 'Reserved for the line', kind: 'qty' },
          { key: 'free_total', label: 'Free stock (all warehouses)', kind: 'qty' }, { key: 'free_used', label: 'Free stock used here (estimate)', kind: 'est' }, { key: 'warehouse', label: 'Warehouse', kind: 'code' },
          { key: 'competing', label: 'Unreserved demand on other open orders', kind: 'qty' }, { key: 'competing_orders', label: 'Other orders', kind: 'int' },
        ], rows }, 'unit', ['outstanding', 'reserved', 'free_used']))
        break
      }
      case 'bom_components': {
        const rows = lines.flatMap((l) => l.components.map((c) => ({ sales_order: so(l), _so_id: l.order.id, _product_id: c.product_id, product: l.line.sku,
          bom: l.bom ? `${l.bom.bom_code} v${l.bom.version}` : null, level: c.level, parent: c.parent_sku ?? l.line.sku, component: c.sku, description: c.product_name,
          kind: c.returnable ? 'Returnable (not consumed)' : c.has_bom ? 'Subassembly' : c.purchasable ? 'Bought-in material' : 'In-house material',
          unit: c.unit, required: c.required, line_reserved: c.line_reserved, available: c.free_available, free_used: c.free_used, made: c.has_bom ? c.made : null,
          shortage: c.returnable ? 0 : c.shortage, purchase: c.purchase_required, incoming: c.incoming })))
        tables.push(withTotals({ ...base, note: 'Per line, for the quantity still to manufacture, seen before this line used anything. A subassembly is taken from stock, then made as far as its own components allow ("Made"); the rest is its shortage, and its missing materials are listed one level down. Returnable ("return to inventory") components are needed on hand but not consumed, so they are never short. Components shared by several products or orders are used once, in planning order.', columns: [
          { key: 'sales_order', label: 'Sales order', kind: 'code' }, { key: 'product', label: 'Finished product', kind: 'code' }, { key: 'bom', label: 'BOM', kind: 'code' },
          { key: 'level', label: 'Level', kind: 'int', weight: 0.5 }, { key: 'parent', label: 'For', kind: 'code' }, { key: 'component', label: 'Component SKU', kind: 'code' },
          { key: 'description', label: 'Component', kind: 'text', weight: 1.8 }, { key: 'kind', label: 'Type', kind: 'text' }, { key: 'unit', label: 'UOM', kind: 'code', weight: 0.6 },
          { key: 'required', label: 'Required', kind: 'qty' }, { key: 'line_reserved', label: 'Reserved for the line', kind: 'qty' }, { key: 'available', label: 'Available stock', kind: 'qty' },
          { key: 'free_used', label: 'Free stock used (estimate)', kind: 'est' }, { key: 'made', label: 'Manufacturable from components (estimate)', kind: 'est' },
          { key: 'shortage', label: 'Shortage', kind: 'qty' }, { key: 'purchase', label: 'Purchase requirement', kind: 'qty' }, { key: 'incoming', label: 'Incoming (open POs)', kind: 'qty' },
        ], rows, alertColumns: ['shortage'], flags: rows.map((r) => (r.shortage > 0 ? 'shortage' : null)) }, 'unit', ['required', 'line_reserved', 'free_used', 'made', 'shortage', 'purchase']))
        break
      }
      case 'shortages': {
        const rows = lines.filter((l) => l.shortage > 0 || l.not_assessed > 0).map((l) => ({
          sales_order: so(l), _so_id: l.order.id, _product_id: l.line.product_id, product: l.line.product_name, sku: l.line.sku, unit: l.line.unit, outstanding: l.outstanding, fg_short: l.has_bom ? 0 : l.shortage,
          mfg_short: l.has_bom ? l.shortage : 0, not_assessed: l.not_assessed, missing: l.components.filter((c) => c.shortage > 0).map((c) => `${c.sku} ${c.shortage} ${c.unit}`).join(', ') || null,
          incoming: l.incoming, expected: l.expected_receipt, classification: l.shortage_class ? SHORTAGE_CLASS_LABELS[l.shortage_class] : 'Not assessed',
        }))
        tables.push(withTotals({ ...base, columns: [
          { key: 'sales_order', label: 'Sales order', kind: 'code' }, { key: 'product', label: 'Finished product', kind: 'text', weight: 2 }, { key: 'sku', label: 'SKU', kind: 'code' },
          { key: 'unit', label: 'UOM', kind: 'code', weight: 0.6 }, { key: 'outstanding', label: 'Outstanding', kind: 'qty' }, { key: 'fg_short', label: 'Finished goods shortage', kind: 'qty' },
          { key: 'mfg_short', label: 'Manufacturing shortage', kind: 'qty' }, { key: 'not_assessed', label: 'Not assessed', kind: 'qty' },
          { key: 'missing', label: 'Missing components', kind: 'text', weight: 2.2 }, { key: 'incoming', label: 'Incoming (open POs)', kind: 'qty' },
          { key: 'expected', label: 'Expected receipt', kind: 'date' }, { key: 'classification', label: 'Classification', kind: 'text', weight: 1.6 },
        ], rows, alertColumns: ['fg_short', 'mfg_short'], flags: rows.map(() => 'shortage' as const) }, 'unit', ['outstanding', 'fg_short', 'mfg_short', 'not_assessed']))
        break
      }
      case 'purchase':
      case 'consolidated_bom': {
        const comps = plan.components ?? []
        const list = id === 'purchase' ? comps.filter((c) => c.action === 'PURCHASE' || (c.kind === 'MATERIAL' && c.net_shortage > 0)) : comps
        const fgPurchase = id === 'purchase' ? lines.filter((l) => !l.has_bom && l.shortage > 0) : []
        const rows = [
          ...list.map((c) => ({ _product_id: c.product_id, kind: c.kind === 'SUBASSEMBLY' ? 'Subassembly' : 'Material', sku: c.sku, description: c.product_name, unit: c.unit, level: c.level,
            gross: c.gross_requirement, reserved: c.line_reserved, available: c.net_available_used, shortage: c.net_shortage, open_po: c.open_purchase,
            open_mfg: c.open_manufacturing, incoming_date: c.expected_incoming, remaining: c.remaining_requirement,
            action: c.unit_mismatch ? 'Manual planning (unit differs)' : c.action === 'NONE' ? 'Covered' : c.action === 'PURCHASE' ? 'Purchase' : c.action === 'MANUFACTURE' ? 'Manufacture' : 'Manual planning',
            orders: c.source_orders.join(', '), required_by: c.earliest_required })),
          ...fgPurchase.map((l) => ({ kind: 'Finished product', sku: l.line.sku, description: l.line.product_name, unit: l.line.unit, level: 0, gross: l.outstanding,
            reserved: l.reserved, available: l.unreserved_stock, shortage: l.shortage, open_po: l.incoming ?? 0, open_mfg: l.unallocated_production, incoming_date: l.expected_receipt,
            remaining: Math.max(l.shortage - (l.incoming ?? 0), 0), action: l.shortage_class ? SHORTAGE_CLASS_LABELS[l.shortage_class] : '—', orders: so(l),
            required_by: l.line.requested_delivery_date ?? l.order.requested_delivery_date })),
        ]
        tables.push(withTotals({ ...base, note: plan.components === null ? 'BOMs or stock are not visible to you: requirements cannot be calculated.'
          : 'All selected orders together: each component is netted once against reservations, free stock, open production and open purchase orders (multi-level). Estimate.',
        columns: [
          { key: 'kind', label: 'Type', kind: 'text' }, { key: 'sku', label: 'Component SKU', kind: 'code' }, { key: 'description', label: 'Description', kind: 'text', weight: 2 },
          { key: 'unit', label: 'UOM', kind: 'code', weight: 0.6 }, { key: 'level', label: 'Level', kind: 'int', weight: 0.5 }, { key: 'gross', label: 'Gross requirement', kind: 'qty' },
          { key: 'reserved', label: 'Existing reservations', kind: 'qty' }, { key: 'available', label: 'Net available stock used', kind: 'est' }, { key: 'shortage', label: 'Net shortage', kind: 'qty' },
          { key: 'open_po', label: 'Open purchase qty', kind: 'qty' }, { key: 'open_mfg', label: 'Open manufacturing qty', kind: 'qty' }, { key: 'incoming_date', label: 'Expected incoming', kind: 'date' },
          { key: 'remaining', label: 'Remaining requirement', kind: 'qty' }, { key: 'action', label: 'Action', kind: 'text' }, { key: 'orders', label: 'Source sales orders', kind: 'text', weight: 1.5 },
          { key: 'required_by', label: 'Earliest required', kind: 'date' },
        ], rows, alertColumns: ['remaining'], flags: rows.map((r) => (r.remaining > 0 ? 'shortage' : null)) }, 'unit', ['gross', 'reserved', 'available', 'shortage', 'open_po', 'open_mfg', 'remaining']))
        break
      }
      case 'incoming': {
        const pids = new Set([...lines.map((l) => l.line.product_id), ...lines.flatMap((l) => l.components.map((c) => c.product_id)), ...(plan.components ?? []).map((c) => c.product_id)])
        const rows = (data.incoming ?? []).filter((i) => pids.has(i.product_id)).map((i) => ({ _po_id: i.purchase_order_id, _product_id: i.product_id, po_number: i.po_number, status: i.status, supplier: i.supplier_name,
          sku: prodById.get(i.product_id)?.sku ?? '', product: prodById.get(i.product_id)?.product_name ?? '', unit: i.unit, ordered: Number(i.ordered), received: Number(i.accepted),
          pending: Number(i.pending), expected: i.expected_delivery_date }))
        tables.push(withTotals({ ...base, note: data.incoming ? 'Open purchase orders (approved, sent, partly received). Incoming quantities are shown separately and are never counted as available stock.' : 'Purchase orders are not visible to you.',
          columns: [
            { key: 'po_number', label: 'Purchase order', kind: 'code' }, { key: 'status', label: 'Status', kind: 'text' }, { key: 'supplier', label: 'Supplier', kind: 'text', weight: 1.6 },
            { key: 'sku', label: 'SKU', kind: 'code' }, { key: 'product', label: 'Product', kind: 'text', weight: 2 }, { key: 'unit', label: 'UOM', kind: 'code', weight: 0.6 },
            { key: 'ordered', label: 'Ordered', kind: 'qty' }, { key: 'received', label: 'Accepted', kind: 'qty' }, { key: 'pending', label: 'Pending', kind: 'qty' }, { key: 'expected', label: 'Expected', kind: 'date' },
          ], rows }, 'unit', ['ordered', 'received', 'pending']))
        break
      }
      case 'dispatches':
      case 'fulfilled': {
        const rows = data.fulfilments.filter((f) => orderIds.has(f.sales_order_id)).flatMap((f) => f.lines.filter((x) => lineIds.has(x.line_id) && Number(x.dispatched) > 0).map((x) => {
          const l = lines.find((y) => y.line.id === x.line_id)!
          const invs = (data.invoices ?? []).filter((inv) => inv.lines.some((il) => il.line_id === x.line_id)).map((inv) => inv.invoice_number ?? '(draft)')
          return { sales_order: so(l), _so_id: l.order.id, _product_id: l.line.product_id, product: l.line.product_name, sku: l.line.sku, unit: l.line.unit, dispatched: Number(x.dispatched), date: f.dispatched_at, consignment: f.fulfilment_number,
            reference: [f.delivery_reference, f.eway_bill_number ? `e-way ${f.eway_bill_number}` : null, f.document_references].filter(Boolean).join(' · ') || null,
            status: f.status, warehouse: f.warehouse_code, invoice: data.invoices ? ([...new Set(invs)].join(', ') || 'Not invoiced') : 'No access',
            transport: [f.carrier_name, f.transport_mode, f.vehicle_number, f.lr_number ? `LR ${f.lr_number}` : null].filter(Boolean).join(' · ') || null, remaining: l.outstanding }
        }))
        tables.push(withTotals({ ...base, note: 'Dispatched quantity is the fulfilment; invoiced quantity is shown separately and never added to it.', columns: [
          { key: 'sales_order', label: 'Sales order', kind: 'code' }, { key: 'product', label: 'Product', kind: 'text', weight: 2 }, { key: 'sku', label: 'SKU', kind: 'code' },
          { key: 'unit', label: 'UOM', kind: 'code', weight: 0.6 }, { key: 'dispatched', label: 'Dispatched', kind: 'qty' }, { key: 'date', label: 'Dispatch date', kind: 'datetime' },
          { key: 'consignment', label: 'Consignment / challan', kind: 'code' }, { key: 'reference', label: 'Dispatch reference', kind: 'text', weight: 1.4 }, { key: 'status', label: 'Status', kind: 'text' },
          { key: 'warehouse', label: 'Warehouse', kind: 'code' }, { key: 'invoice', label: 'Invoice', kind: 'code' }, { key: 'transport', label: 'Transport', kind: 'text', weight: 1.5 },
          { key: 'remaining', label: 'Remaining on line', kind: 'qty' },
        ], rows }, 'unit', ['dispatched']))
        break
      }
      case 'outstanding': {
        const rows = lines.filter((l) => l.outstanding > 0).map((l) => ({ sales_order: so(l), _so_id: l.order.id, _product_id: l.line.product_id, product: l.line.product_name, sku: l.line.sku, unit: l.line.unit, ordered: l.ordered,
          fulfilled: l.fulfilled, cancelled: l.cancelled, outstanding: l.outstanding, reserved: l.reserved, production: l.allocated_production, free_stock: l.unreserved_stock,
          unlinked: l.unallocated_production, manufacturable: l.manufacturable, shortage: l.shortage, not_assessed: l.not_assessed, status: LINE_STATUS_LABELS[l.status] }))
        tables.push(withTotals({ ...base, note: 'Outstanding = ordered - cancelled - dispatched. Its parts are mutually exclusive: reserved + linked production (confirmed) + free stock + unlinked production + manufacturable (estimates) + shortage + not assessed = outstanding.',
          columns: [
            { key: 'sales_order', label: 'Sales order', kind: 'code' }, { key: 'product', label: 'Product', kind: 'text', weight: 2 }, { key: 'sku', label: 'SKU', kind: 'code' },
            { key: 'unit', label: 'UOM', kind: 'code', weight: 0.6 }, { key: 'ordered', label: 'Ordered', kind: 'qty' }, { key: 'fulfilled', label: 'Fulfilled', kind: 'qty' },
            { key: 'cancelled', label: 'Cancelled', kind: 'qty' }, { key: 'outstanding', label: 'Outstanding', kind: 'qty' }, { key: 'reserved', label: 'Reserved', kind: 'qty' },
            { key: 'production', label: 'Linked production', kind: 'qty' }, { key: 'free_stock', label: 'Free stock (est.)', kind: 'est' }, { key: 'unlinked', label: 'Unlinked production (est.)', kind: 'est' },
            { key: 'manufacturable', label: 'Manufacturable (est.)', kind: 'est' }, { key: 'shortage', label: 'Shortage', kind: 'qty' }, { key: 'not_assessed', label: 'Not assessed', kind: 'qty' },
            { key: 'status', label: 'Status', kind: 'text', weight: 1.4 },
          ], rows, alertColumns: ['shortage'] }, 'unit', ['ordered', 'fulfilled', 'cancelled', 'outstanding', 'reserved', 'production', 'free_stock', 'unlinked', 'manufacturable', 'shortage', 'not_assessed']))
        break
      }
      case 'cancelled': {
        const recs = cancellationRecords(data).filter((c) => orderIds.has(c.sales_order_id))
        const rows = [
          ...lines.filter((l) => l.cancelled > 0).map((l) => {
            const rec = recs.find((c) => c.sales_order_id === l.order.id && c.lines.some((x) => x.line_no === l.line.line_no)) ?? recs.find((c) => c.sales_order_id === l.order.id && c.source !== 'EDIT')
            return { sales_order: so(l), _so_id: l.order.id, _product_id: l.line.product_id, product: l.line.product_name, sku: l.line.sku, unit: l.line.unit, cancelled: l.cancelled, date: rec?.date ?? l.order.cancelled_at,
              reason: rec?.reason ?? l.order.cancel_reason, source: rec ? (rec.source === 'AUTO_EXPIRY' ? 'Automatic expiry' : rec.source === 'EDIT' ? 'Order edit' : 'Manual') : (l.order.cancellation_source === 'AUTO_EXPIRY' ? 'Automatic expiry' : 'Manual'),
              by: rec?.by ?? l.order.cancelled_by_name ?? (l.order.cancellation_source === 'AUTO_EXPIRY' ? 'System' : null), reference: rec?.reference ?? null,
              released: rec?.released ?? null, value: l.values.cancelled, currency: l.values.currency }
          }),
        ]
        tables.push(withTotals({ ...base, columns: [
          { key: 'sales_order', label: 'Sales order', kind: 'code' }, { key: 'product', label: 'Product', kind: 'text', weight: 2 }, { key: 'sku', label: 'SKU', kind: 'code' },
          { key: 'unit', label: 'UOM', kind: 'code', weight: 0.6 }, { key: 'cancelled', label: 'Cancelled', kind: 'qty' }, { key: 'date', label: 'Cancellation date', kind: 'datetime' },
          { key: 'reason', label: 'Reason', kind: 'text', weight: 2 }, { key: 'source', label: 'Source', kind: 'text' }, { key: 'by', label: 'Cancelled by', kind: 'text' },
          { key: 'reference', label: 'Reference', kind: 'code', weight: 1.4 }, { key: 'released', label: 'Reservation released (order)', kind: 'qty' },
          { key: 'value', label: 'Cancelled value excl. GST', kind: 'money' }, { key: 'currency', label: 'Currency', kind: 'code', weight: 0.6 },
        ], rows }, 'unit', ['cancelled'], ['value']))
        break
      }
      case 'expiry': {
        const hist = expiryHistory(data)
        const rows = orders.map((o) => {
          const left = daysLeft(o.expiry_date, data.today)
          const changes = hist.filter((h) => h.sales_order_number === o.sales_order_number)
          return { _so_id: o.id, sales_order: o.sales_order_number, customer_po: o.customer_po_number, expiry_date: o.expiry_date, po_expiry: o.customer_po_expiry_date, po_days_left: daysLeft(o.customer_po_expiry_date, data.today),
            po_status: !o.customer_po_expiry_date ? 'Not set' : daysLeft(o.customer_po_expiry_date, data.today)! < 0 ? 'Customer PO expired' : daysLeft(o.customer_po_expiry_date, data.today)! <= 7 ? 'Customer PO expiring soon' : 'Customer PO valid',
            days_left: left,
            status: o.cancellation_source === 'AUTO_EXPIRY' ? 'Auto cancelled' : !o.expiry_date ? 'No expiry' : o.order_status === 'CANCELLED' || o.order_status === 'FULFILLED' ? 'Closed'
              : o.expiry_review_reason ? 'Expired – requires review' : left! < 0 ? 'Expired' : left === 0 ? 'Expires today' : left! <= 7 ? 'Expiring soon' : 'Active',
            auto_cancel: o.cancellation_source === 'AUTO_EXPIRY' ? `Cancelled ${o.cancelled_at ?? ''}`.trim() : o.expiry_last_error ? `Last attempt failed: ${o.expiry_last_error}` : null,
            review: o.expiry_review_reason, history: changes.map((h) => `${h.date.slice(0, 10)}: ${h.old ?? 'none'} → ${h.new ?? 'none'} (${h.by ?? 'unknown'})`).join('; ') || null }
        })
        tables.push({ ...base, note: 'Asia/Kolkata. The order is valid through its sales order expiry date; outstanding quantities are cancelled automatically from the next day (existing scheduler). The customer PO expiry is information only and never cancels anything.', columns: [
          { key: 'sales_order', label: 'Sales order', kind: 'code' }, { key: 'customer_po', label: 'Customer PO', kind: 'code' }, { key: 'expiry_date', label: 'Sales order expiry', kind: 'date' },
          { key: 'days_left', label: 'Days remaining', kind: 'int' }, { key: 'po_expiry', label: 'Customer PO expiry (information)', kind: 'date' },
          { key: 'po_days_left', label: 'PO days remaining', kind: 'int' }, { key: 'po_status', label: 'Customer PO status', kind: 'text' }, { key: 'status', label: 'Expiry status', kind: 'text' },
          { key: 'auto_cancel', label: 'Automatic cancellation', kind: 'text', weight: 1.4 }, { key: 'review', label: 'Requires review', kind: 'text', weight: 2 },
          { key: 'history', label: 'Expiry change history', kind: 'text', weight: 2.2 },
        ], rows, flags: rows.map((r) => (r.status.startsWith('Expired') ? 'shortage' : r.status === 'Expires today' || r.status === 'Expiring soon' ? 'warning' : null)) })
        break
      }
      case 'financial': {
        const rows = lines.map((l) => ({ sales_order: so(l), _so_id: l.order.id, _product_id: l.line.product_id, product: l.line.product_name, sku: l.line.sku, currency: l.values.currency, original: l.values.original, discount: l.values.discount,
          net: l.values.net, fulfilled: l.values.fulfilled, outstanding: l.values.outstanding, cancelled: l.values.cancelled, invoiced: data.invoices ? l.values.invoiced : null,
          gst: l.values.gst, total: l.values.total_incl_gst }))
        const charges = orders.filter((o) => Number(o.freight_amount) + Number(o.other_charges_amount) > 0).map((o) => ({ sales_order: o.sales_order_number, product: 'Freight and other charges', sku: null,
          currency: o.currency, original: null, discount: null, net: Number(o.freight_amount) + Number(o.other_charges_amount), fulfilled: null, outstanding: null, cancelled: null, invoiced: null, gst: null, total: null }))
        tables.push(withTotals({ ...base, note: 'Values from the order lines (prices, discounts and rounding as saved on the order; never current Product Master prices). Original value = fulfilled + cancelled + outstanding; net value (after cancellations) = fulfilled + outstanding, so cancelled quantities are never in the outstanding value. Invoiced value from posted invoices, shown separately.',
          columns: [
            { key: 'sales_order', label: 'Sales order', kind: 'code' }, { key: 'product', label: 'Product', kind: 'text', weight: 2 }, { key: 'sku', label: 'SKU', kind: 'code' },
            { key: 'currency', label: 'Currency', kind: 'code', weight: 0.6 }, { key: 'original', label: 'Original value', kind: 'money' }, { key: 'discount', label: 'Discount (original)', kind: 'money' },
            { key: 'fulfilled', label: 'Fulfilled value', kind: 'money' }, { key: 'cancelled', label: 'Cancelled value', kind: 'money' }, { key: 'outstanding', label: 'Outstanding value', kind: 'money' },
            { key: 'net', label: 'Net value after cancellations', kind: 'money' }, { key: 'invoiced', label: 'Invoiced value (posted)', kind: 'money' }, { key: 'gst', label: 'GST', kind: 'money' },
            { key: 'total', label: 'Total incl. GST', kind: 'money' },
          ], rows: [...rows, ...charges] }, null, [], ['original', 'discount', 'net', 'fulfilled', 'outstanding', 'cancelled', 'invoiced', 'gst', 'total']))
        break
      }
      case 'matrix':
      case 'breakdown': {
        const rows = lines.map((l) => ({ sales_order: so(l), _so_id: l.order.id, _product_id: l.line.product_id, customer_po: l.order.customer_po_number, customer: l.order.customer_name, product: l.line.product_name, sku: l.line.sku,
          ean: prodById.get(l.line.product_id)?.ean ?? null, unit: l.line.unit, ordered: l.ordered, cancelled: l.cancelled, fulfilled: l.fulfilled, outstanding: l.outstanding,
          reserved: l.reserved, ready: l.ready_to_dispatch, free_stock: l.unreserved_stock, production: l.allocated_production, unlinked: l.unallocated_production,
          to_produce: l.to_produce, manufacturable: l.manufacturable, shortage: l.shortage, purchase: !l.has_bom ? l.shortage : 0, mfg: l.has_bom ? l.to_produce : 0,
          incoming: l.incoming, expected_completion: l.expected_completion, expected_receipt: l.expected_receipt, expiry: l.order.expiry_date, po_expiry: l.order.customer_po_expiry_date,
          unit_price: Number(l.line.unit_price ?? 0), currency: l.values.currency, value: l.values.net, original_value: l.values.original, cancelled_value: l.values.cancelled,
          fulfilled_value: l.values.fulfilled, outstanding_value: l.values.outstanding,
          pct: l.fulfilment_pct, status: LINE_STATUS_LABELS[l.status] }))
        const cols: ExportColumn[] = id === 'breakdown'
          ? [{ key: 'sales_order', label: 'Sales order', kind: 'code' }, { key: 'customer_po', label: 'Customer PO', kind: 'code' }, { key: 'customer', label: 'Customer', kind: 'text', weight: 1.6 },
            { key: 'sku', label: 'SKU', kind: 'code' }, { key: 'product', label: 'Product', kind: 'text', weight: 1.8 }, { key: 'unit', label: 'UOM', kind: 'code', weight: 0.6 },
            { key: 'ordered', label: 'Original qty', kind: 'qty' }, { key: 'reserved', label: 'Reserved', kind: 'qty' }, { key: 'production', label: 'Production allocation', kind: 'qty' },
            { key: 'fulfilled', label: 'Fulfilled', kind: 'qty' }, { key: 'outstanding', label: 'Outstanding', kind: 'qty' }, { key: 'expiry', label: 'Sales order expiry', kind: 'date' },
            { key: 'po_expiry', label: 'Customer PO expiry', kind: 'date' }, { key: 'currency', label: 'Currency', kind: 'code', weight: 0.6 },
            { key: 'original_value', label: 'Original value excl. GST', kind: 'money' }, { key: 'cancelled_value', label: 'Cancelled value', kind: 'money' },
            { key: 'value', label: 'Net value excl. GST', kind: 'money' }, { key: 'fulfilled_value', label: 'Fulfilled value', kind: 'money' },
            { key: 'outstanding_value', label: 'Outstanding value', kind: 'money' }]
          : [{ key: 'sales_order', label: 'Sales order', kind: 'code' }, { key: 'product', label: 'Product', kind: 'text', weight: 2 }, { key: 'sku', label: 'SKU', kind: 'code' },
            { key: 'ean', label: 'EAN', kind: 'code' }, { key: 'unit', label: 'UOM', kind: 'code', weight: 0.6 }, { key: 'ordered', label: 'Ordered', kind: 'qty' },
            { key: 'cancelled', label: 'Cancelled', kind: 'qty' }, { key: 'fulfilled', label: 'Fulfilled', kind: 'qty' }, { key: 'outstanding', label: 'Outstanding', kind: 'qty' },
            { key: 'reserved', label: 'Reserved', kind: 'qty' }, { key: 'ready', label: 'Ready to dispatch', kind: 'qty' }, { key: 'free_stock', label: 'Free FG (est.)', kind: 'est' },
            { key: 'production', label: 'Active production', kind: 'qty' }, { key: 'unlinked', label: 'Unlinked production (est.)', kind: 'est' },
            { key: 'to_produce', label: 'To be produced', kind: 'qty' }, { key: 'manufacturable', label: 'Manufacturable (est.)', kind: 'est' }, { key: 'shortage', label: 'Shortage', kind: 'qty' },
            { key: 'purchase', label: 'Purchase requirement', kind: 'qty' }, { key: 'mfg', label: 'Manufacturing requirement', kind: 'qty' }, { key: 'incoming', label: 'Incoming', kind: 'qty' },
            { key: 'expected_completion', label: 'Expected completion', kind: 'date' }, { key: 'expected_receipt', label: 'Expected receipt', kind: 'date' }, { key: 'expiry', label: 'Sales order expiry', kind: 'date' },
            { key: 'po_expiry', label: 'Customer PO expiry', kind: 'date' }, { key: 'unit_price', label: 'Unit price', kind: 'money' }, { key: 'currency', label: 'Currency', kind: 'code', weight: 0.6 },
            { key: 'original_value', label: 'Original value', kind: 'money' }, { key: 'cancelled_value', label: 'Cancelled value', kind: 'money' }, { key: 'value', label: 'Net value excl. GST', kind: 'money' },
            { key: 'fulfilled_value', label: 'Fulfilled value', kind: 'money' }, { key: 'outstanding_value', label: 'Outstanding value', kind: 'money' }, { key: 'pct', label: 'Fulfilment %', kind: 'pct' },
            { key: 'status', label: 'Status', kind: 'text', weight: 1.4 }]
        tables.push(withTotals({ ...base, columns: cols, rows, alertColumns: ['shortage'], flags: rows.map((r) => (r.shortage > 0 ? 'shortage' : null)) }, 'unit',
          id === 'breakdown' ? ['ordered', 'reserved', 'production', 'fulfilled', 'outstanding']
            : ['ordered', 'cancelled', 'fulfilled', 'outstanding', 'reserved', 'ready', 'free_stock', 'production', 'unlinked', 'to_produce', 'manufacturable', 'shortage', 'purchase', 'mfg'],
          id === 'breakdown' ? ['original_value', 'cancelled_value', 'value', 'fulfilled_value', 'outstanding_value'] : ['original_value', 'cancelled_value', 'value', 'fulfilled_value', 'outstanding_value']))
        break
      }
      case 'consolidated_products': {
        const groups = groupByProduct(sub)
        const rows = groups.map((g) => ({ _product_id: g.product_id, sku: g.sku, product: g.product_name, ean: g.product?.ean ?? null, unit: g.unit, orders: g.lines.map((l) => l.order.sales_order_number).join(', '),
          ordered: g.ordered, fulfilled: g.fulfilled, cancelled: g.cancelled, outstanding: g.outstanding, reserved: g.reserved, free_stock: g.free_stock,
          production: g.allocated_production, unlinked: g.unallocated_production, manufacturable: g.manufacturable, shortage: g.shortage,
          purchase: g.lines.filter((l) => !l.has_bom).reduce((s, l) => s + l.shortage, 0),
          currency: Object.keys(g.net_value)[0] ?? 'INR', value: Object.values(g.net_value)[0] ?? 0 }))
        tables.push(withTotals({ ...base, note: 'Identical products (same Product Master ID and unit) combined across the selected orders.', columns: [
          { key: 'sku', label: 'SKU', kind: 'code' }, { key: 'product', label: 'Product', kind: 'text', weight: 2 }, { key: 'ean', label: 'EAN', kind: 'code' },
          { key: 'unit', label: 'UOM', kind: 'code', weight: 0.6 }, { key: 'orders', label: 'Sales orders', kind: 'text', weight: 1.6 }, { key: 'ordered', label: 'Ordered', kind: 'qty' },
          { key: 'fulfilled', label: 'Fulfilled', kind: 'qty' }, { key: 'cancelled', label: 'Cancelled', kind: 'qty' }, { key: 'outstanding', label: 'Outstanding', kind: 'qty' },
          { key: 'reserved', label: 'Reserved', kind: 'qty' }, { key: 'free_stock', label: 'Available stock (est.)', kind: 'est' }, { key: 'production', label: 'Active production', kind: 'qty' },
          { key: 'unlinked', label: 'Unlinked production (est.)', kind: 'est' }, { key: 'manufacturable', label: 'Pending manufacturing (est.)', kind: 'est' },
          { key: 'shortage', label: 'Shortage', kind: 'qty' }, { key: 'purchase', label: 'Purchase requirement', kind: 'qty' }, { key: 'currency', label: 'Currency', kind: 'code', weight: 0.6 },
          { key: 'value', label: 'Value excl. GST', kind: 'money' },
        ], rows, alertColumns: ['shortage'], flags: rows.map((r) => (r.shortage > 0 ? 'shortage' : null)) }, 'unit',
        ['ordered', 'fulfilled', 'cancelled', 'outstanding', 'reserved', 'free_stock', 'production', 'unlinked', 'manufacturable', 'shortage', 'purchase'], ['value']))
        break
      }
    }
  }
  return tables
}

// ---------------------------------------------------------------------------------------------------------------
// Formats
// ---------------------------------------------------------------------------------------------------------------
const fmtNum = (n: number, d = 3) => new Intl.NumberFormat('en-IN', { maximumFractionDigits: d }).format(n)
const fmtMoney = (n: number) => new Intl.NumberFormat('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(n)
/** Amount in the order's own currency (symbol from the currency code; never assumed to be INR). */
export function fmtCurrency(n: number, currency: string): string {
  try {
    return new Intl.NumberFormat('en-IN', { style: 'currency', currency: currency || 'INR', minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(n)
  } catch {
    return `${currency} ${fmtMoney(n)}`
  }
}
const fmtDate = (s: string) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/.exec(s)
  if (!m) return s
  const mon = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(m[2]) - 1]
  return `${m[3]} ${mon} ${m[1]}${m[4] ? ` ${m[4]}:${m[5]}` : ''}`
}

/** Display text of a cell (PDF and screen). */
export function cellText(v: string | number | null | undefined, kind: ColKind, currency?: string | null): string {
  if (v === null || v === undefined || v === '') return '—'
  if (typeof v === 'number') return kind === 'money' ? (currency ? fmtCurrency(v, currency) : fmtMoney(v)) : kind === 'pct' ? `${fmtNum(v, 1)}%` : kind === 'int' ? String(v) : fmtNum(v)
  if (kind === 'date' || kind === 'datetime') return fmtDate(v)
  // Status codes (PARTIALLY_DISPATCHED) read as words on screen and in the PDF; CSV and Excel keep the codes.
  if (kind === 'text' && /^[A-Z][A-Z0-9]*(_[A-Z0-9]+)+$/.test(v)) return v.replace(/_/g, ' ').toLowerCase().replace(/^./, (c) => c.toUpperCase())
  return v
}

/** Text written to CSV: formula-like text is prefixed with an apostrophe; codes kept as text. */
export function csvCell(v: string | number | null | undefined): string {
  if (v === null || v === undefined) return ''
  if (typeof v === 'number') return String(v)
  const s = /^[=+\-@\t\r]/.test(v) ? `'${v}` : v
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

export function headerLines(ctx: ExportContext, lines: LinePlan[]): string[] {
  const orderIds = new Set(lines.map((l) => l.order.id))
  const orders = ctx.data.orders.filter((o) => orderIds.has(o.id))
  const customers = [...new Set(orders.map((o) => o.customer_name))]
  return [
    'ALTON ERP – Sales Order Fulfilment Report',
    `Generated: ${fmtDate(ctx.generatedAt.toISOString().replace('T', ' ').slice(0, 16))} UTC · Data as of: ${fmtDate(ctx.data.as_of.slice(0, 16))} UTC · Planning priority: ${PRIORITY_LABELS[ctx.plan.priority]}`,
    `Sales orders: ${orders.map((o) => o.sales_order_number + (o.customer_po_number ? ` (PO ${o.customer_po_number})` : '')).join(', ') || '—'}`,
    `Customers: ${customers.join(', ') || '—'}`,
    `Filters: ${ctx.filters?.length ? ctx.filters.join('; ') : 'None'}`,
    'Confirmed = from existing records (dispatches, cancellations, reservations, linked production). Estimate = planning simulation only (nothing is reserved or allocated).',
  ]
}

function xStyleFor(kind: ColKind, flag: Flag): XStyle {
  if (flag === 'total') return kind === 'money' ? 'total_money' : kind === 'qty' || kind === 'est' || kind === 'int' ? 'total_qty' : 'total_label'
  switch (kind) {
    case 'code': return 'code'
    case 'qty': case 'int': return 'qty'
    case 'est': return 'estimate'
    case 'money': return 'money'
    case 'pct': return 'pct'
    case 'date': return 'date'
    case 'datetime': return 'datetime'
    default: return 'text'
  }
}

export function toXlsxSheets(ctx: ExportContext, tables: ExportTable[], lines: LinePlan[]): XSheet[] {
  const head = headerLines(ctx, lines)
  return tables.map((t) => {
    const rows: XRowCell[][] = [[{ v: head[0], s: 'title' }], ...head.slice(1).map((h) => [{ v: h, s: 'subtitle' } as XCell])]
    rows.push([{ v: t.title + (t.note ? ` – ${t.note}` : ''), s: 'muted' }])
    rows.push([])
    const headerRow = rows.length
    rows.push(t.columns.map((c) => ({ v: c.label, s: 'header' as const })))
    t.rows.forEach((r, i) => {
      rows.push(t.columns.map((c) => {
        const v = r[c.key]
        const style = xStyleFor(c.kind, t.flags[i])
        if (c.kind === 'code' || c.kind === 'text') return { v: v === null || v === undefined ? null : String(v), s: style }
        const cur = c.kind === 'money' && typeof r.currency === 'string' && r.currency ? r.currency : null
        return { v: v ?? null, s: style, date: c.kind === 'date' || c.kind === 'datetime', cur }
      }))
    })
    const dataEnd = headerRow + t.rows.filter((_, i) => t.flags[i] !== 'total').length
    const conditional: XConditional[] = (t.alertColumns ?? []).map((key) => {
      const ci = t.columns.findIndex((c) => c.key === key)
      if (ci < 0 || dataEnd <= headerRow) return null
      const col = colName(ci)
      return { range: `${col}${headerRow + 2}:${col}${dataEnd + 1}`, formula: `AND(ISNUMBER(${col}${headerRow + 2}),${col}${headerRow + 2}>0)`, style: 'bad' as const }
    }).filter((x): x is NonNullable<typeof x> => x !== null)
    const days = t.columns.findIndex((c) => c.key === 'days_left')
    if (days >= 0 && dataEnd > headerRow) {
      const col = colName(days)
      conditional.push({ range: `${col}${headerRow + 2}:${col}${dataEnd + 1}`, formula: `AND(ISNUMBER(${col}${headerRow + 2}),${col}${headerRow + 2}<0)`, style: 'bad' })
      conditional.push({ range: `${col}${headerRow + 2}:${col}${dataEnd + 1}`, formula: `AND(ISNUMBER(${col}${headerRow + 2}),${col}${headerRow + 2}>=0,${col}${headerRow + 2}<=3)`, style: 'warn' })
    }
    const widths = t.columns.map((c) => Math.min(48, Math.max(c.label.length + 2, c.kind === 'money' ? 14 : c.kind === 'date' ? 12 : c.kind === 'datetime' ? 17 : 10,
      ...t.rows.slice(0, 300).map((r) => String(r[c.key] ?? '').length + 1))))
    return { name: t.sheet, rows, widths, freezeRows: headerRow + 1, autoFilter: { headerRow, lastRow: Math.max(dataEnd, headerRow), columns: t.columns.length }, conditional,
      landscape: t.columns.length > 8 }
  })
}

export function toCsvFiles(ctx: ExportContext, tables: ExportTable[], lines: LinePlan[]): { name: string; data: string }[] {
  const head = headerLines(ctx, lines)
  return tables.map((t) => {
    const body = [
      ...head.map((h) => csvCell(h)), csvCell(t.title), '',
      t.columns.map((c) => csvCell(c.label)).join(','),
      ...t.rows.map((r) => t.columns.map((c) => csvCell(r[c.key] as string | number | null)).join(',')),
    ]
    return { name: `${t.sheet.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '')}.csv`, data: '﻿' + body.join('\r\n') + '\r\n' }
  })
}

export async function toPdf(ctx: ExportContext, tables: ExportTable[], lines: LinePlan[], logo: { data: Uint8Array; width: number; height: number } | null,
  text: { fonts?: PdfFonts | null; rasterizer?: TextRasterizer | null } = {}): Promise<Uint8Array> {
  const orderIds = new Set(lines.map((l) => l.order.id))
  const orders = ctx.data.orders.filter((o) => orderIds.has(o.id))
  const sub: Plan = { ...ctx.plan, lines }
  const k = kpis(sub)
  const doc = new PdfReport({
    title: 'Sales Order Fulfilment Report',
    subtitle: orders.length === 1 ? `${orders[0].sales_order_number} · ${orders[0].customer_name}` : `${orders.length} sales orders (consolidated)`,
    generatedAt: `${fmtDate(ctx.generatedAt.toISOString().slice(0, 16))} UTC`,
    logo,
    footer: 'ALTON ERP · Sales Order Fulfilment',
    fonts: text.fonts ?? null,
    rasterizer: text.rasterizer ?? null,
  })
  doc.heading(orders.length === 1 ? 'Sales order' : 'Sales orders')
  if (orders.length === 1) {
    const o = orders[0]
    doc.keyValues([
      ['Sales order', o.sales_order_number], ['Customer', o.customer_name], ['Customer PO', o.customer_po_number ?? '—'],
      ['Order date', fmtDate(o.order_date)], ['Customer PO date', o.customer_po_date ? fmtDate(o.customer_po_date) : '—'], ['Expected delivery', o.requested_delivery_date ? fmtDate(o.requested_delivery_date) : '—'],
      ['Sales order expiry', o.expiry_date ? `${fmtDate(o.expiry_date)} (${daysLeft(o.expiry_date, ctx.data.today)} days)` : 'No expiry'],
      ['Customer PO expiry (information)', o.customer_po_expiry_date ? `${fmtDate(o.customer_po_expiry_date)} (${daysLeft(o.customer_po_expiry_date, ctx.data.today)} days)` : 'Not set'],
      ['Status', o.status], ['Warehouse', o.warehouse_code ?? 'Any'], ['Currency', o.currency],
    ])
  } else {
    doc.paragraph(orders.map((o) => `${o.sales_order_number} – ${o.customer_name}${o.customer_po_number ? ` (PO ${o.customer_po_number})` : ''}`).join(' · '))
  }
  for (const h of headerLines(ctx, lines).slice(1)) doc.paragraph(h, 7.5)
  doc.heading('Fulfilment progress')
  doc.progress('Quantity fulfilled', k.fulfilment_pct)
  // Values per currency (different currencies are never added together).
  for (const cur of Object.keys(k.values.original).sort()) {
    const orig = k.values.original[cur] ?? 0
    const pct = (v: number | undefined) => (orig > 0 ? Math.round(((v ?? 0) / orig) * 1000) / 10 : null)
    doc.progress(`Value fulfilled (${cur}, excl. GST)`, pct(k.values.fulfilled[cur]))
    doc.progress(`Value cancelled (${cur})`, pct(k.values.cancelled[cur]))
    doc.progress(`Value outstanding (${cur})`, pct(k.values.outstanding[cur]))
    doc.paragraph(`${cur}: original ${fmtCurrency(orig, cur)} = fulfilled ${fmtCurrency(k.values.fulfilled[cur] ?? 0, cur)} + cancelled ${fmtCurrency(k.values.cancelled[cur] ?? 0, cur)} + outstanding ${fmtCurrency(k.values.outstanding[cur] ?? 0, cur)} (excl. GST)`, 7.5)
  }
  for (const t of tables) {
    const styles: PdfRowStyle[] = t.flags.map((f) => f)
    doc.table({
      title: t.title, note: t.note, landscape: t.columns.length > 8,
      columns: t.columns.map((c) => ({ label: c.label, weight: c.weight ?? (['qty', 'est', 'money', 'int', 'pct'].includes(c.kind) ? 0.9 : 1), align: ['qty', 'est', 'money', 'int', 'pct'].includes(c.kind) ? 'right' : 'left' })),
      rows: t.rows.map((r) => t.columns.map((c) => cellText(r[c.key], c.kind, typeof r.currency === 'string' ? r.currency : null) + (c.kind === 'est' && typeof r[c.key] === 'number' && (r[c.key] as number) > 0 ? ' (est.)' : ''))),
      rowStyles: styles,
    })
  }
  return doc.build()
}

// ---------------------------------------------------------------------------------------------------------------
// Download (browser)
// ---------------------------------------------------------------------------------------------------------------
function download(bytes: Uint8Array | string, fileName: string, type: string) {
  const blob = new Blob([bytes as BlobPart], { type })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = fileName
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

/** The ALTON logo as a JPEG on white (PDF images); null when it cannot be loaded. */
export async function loadLogoJpeg(src = '/alton-logo.png'): Promise<{ data: Uint8Array; width: number; height: number } | null> {
  try {
    const img = new Image()
    img.src = src
    await img.decode()
    const scale = Math.min(1, 600 / img.naturalWidth)
    const canvas = document.createElement('canvas')
    canvas.width = Math.round(img.naturalWidth * scale)
    canvas.height = Math.round(img.naturalHeight * scale)
    const g = canvas.getContext('2d')
    if (!g) return null
    g.fillStyle = '#ffffff'
    g.fillRect(0, 0, canvas.width, canvas.height)
    g.drawImage(img, 0, 0, canvas.width, canvas.height)
    const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/jpeg', 0.92))
    if (!blob) return null
    return { data: new Uint8Array(await blob.arrayBuffer()), width: canvas.width, height: canvas.height }
  } catch {
    return null
  }
}

/** The report fonts (public/fonts, Noto Sans, SIL Open Font License); null when they cannot be loaded (standard fonts then). */
export async function loadPdfFonts(): Promise<PdfFonts | null> {
  try {
    const [r, b] = await Promise.all(['/fonts/NotoSans-Regular.ttf', '/fonts/NotoSans-Bold.ttf'].map(async (u) => {
      const res = await fetch(u)
      if (!res.ok) throw new Error(u)
      return new Uint8Array(await res.arrayBuffer())
    }))
    return { regular: r, bold: b }
  } catch {
    return null
  }
}

/** Draws text the report font has no glyphs for (e.g. Devanagari) with the browser's own fonts and text shaping. */
export function canvasRasterizer(): TextRasterizer | null {
  if (typeof document === 'undefined') return null
  const canvas = document.createElement('canvas')
  const g = canvas.getContext('2d')
  if (!g) return null
  const SCALE = 4
  const family = '"Noto Sans", "Nirmala UI", "Segoe UI", "Mangal", "Noto Sans Devanagari", sans-serif'
  const font = (size: number, bold: boolean) => `${bold ? '700 ' : ''}${size * SCALE}px ${family}`
  return {
    measure(text, size, bold) {
      g.font = font(size, bold)
      return g.measureText(text).width / SCALE
    },
    render(text, size, bold, color) {
      g.font = font(size, bold)
      const m = g.measureText(text)
      const asc = Math.ceil(m.actualBoundingBoxAscent || size * SCALE * 0.9) + 2
      const desc = Math.ceil(m.actualBoundingBoxDescent || size * SCALE * 0.3) + 2
      const w = Math.max(1, Math.ceil(m.width) + 2)
      const h = asc + desc
      const c = document.createElement('canvas')
      c.width = w
      c.height = h
      const cg = c.getContext('2d')!
      cg.font = font(size, bold)
      cg.fillStyle = `rgb(${color.map((x) => Math.round(x * 255)).join(',')})`
      cg.textBaseline = 'alphabetic'
      cg.fillText(text, 1, asc)
      const px = cg.getImageData(0, 0, w, h).data
      const rgb = new Uint8Array(w * h * 3)
      const alpha = new Uint8Array(w * h)
      for (let i = 0; i < w * h; i++) {
        rgb[i * 3] = px[i * 4]; rgb[i * 3 + 1] = px[i * 4 + 1]; rgb[i * 3 + 2] = px[i * 4 + 2]; alpha[i] = px[i * 4 + 3]
      }
      return { width: w, height: h, rgb, alpha, widthPt: w / SCALE, heightPt: h / SCALE, descentPt: desc / SCALE }
    },
  }
}

export type ExportFormat = 'xlsx' | 'pdf' | 'csv'

export async function exportFulfilment(ctx: ExportContext, sections: SectionId[], lines: LinePlan[], format: ExportFormat, fileStem: string): Promise<{ file: string; tables: number }> {
  return exportTables(ctx, buildTables(ctx, sections, lines), lines, format, fileStem)
}

/** Writes already built tables (e.g. a drill-down's filtered rows). */
export async function exportTables(ctx: ExportContext, tables: ExportTable[], lines: LinePlan[], format: ExportFormat, fileStem: string): Promise<{ file: string; tables: number }> {
  const stem = fileStem.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '') || 'fulfilment-report'
  if (format === 'xlsx') {
    const bytes = await buildXlsx(toXlsxSheets(ctx, tables, lines), { title: 'Sales Order Fulfilment Report', author: 'ALTON ERP' })
    download(bytes, `${stem}.xlsx`, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    return { file: `${stem}.xlsx`, tables: tables.length }
  }
  if (format === 'csv') {
    const files = toCsvFiles(ctx, tables, lines)
    if (files.length === 1) {
      download(files[0].data, `${stem}.csv`, 'text/csv;charset=utf-8')
      return { file: `${stem}.csv`, tables: 1 }
    }
    download(await buildZip(files), `${stem}-csv.zip`, 'application/zip')
    return { file: `${stem}-csv.zip`, tables: files.length }
  }
  const [logo, fonts] = await Promise.all([loadLogoJpeg(), loadPdfFonts()])
  const bytes = await toPdf(ctx, tables, lines, logo, { fonts, rasterizer: fonts ? canvasRasterizer() : null })
  download(bytes, `${stem}.pdf`, 'application/pdf')
  return { file: `${stem}.pdf`, tables: tables.length }
}

