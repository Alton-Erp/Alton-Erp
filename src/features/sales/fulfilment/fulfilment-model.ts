// Sales order fulfilment: quantity reconciliation, planning estimates and values for one or several sales orders.
//
// Input: public.sales_order_fulfilment_data (read-only; migration 20261231091800). Everything confirmed comes from existing
// records; this file only adds the ESTIMATES (free stock, unlinked production, manufacturing from free components) and
// computes them once for all selected orders, so the same stock or component is never counted for two lines.
//
// Per line, the outstanding quantity (ordered - cancelled - dispatched, the existing rule) is split into mutually exclusive
// parts, in this order:
//   confirmed  reserved finished goods (this line's open reservations; dispatchable in the V2 workflow)
//   confirmed  production orders linked to the line (planned - completed, open orders only)
//   estimate   free (unreserved) finished goods in the order's warehouse (any warehouse when the order has none)
//   estimate   open production orders linked to no sales order
//   estimate   manufacturable from available components (line's material reservations first, then free stock; multi-level)
//   shortage   the rest
//   not assessed  when stock / BOM / production data is not visible to the user (never shown as zero or as shortage)
// so that ordered = fulfilled (dispatched) + cancelled + the parts above, for every line.

// ---------------------------------------------------------------------------------------------------------------
// Data from the server
// ---------------------------------------------------------------------------------------------------------------
export interface FdOrder {
  id: string
  sales_order_number: string
  source: string
  customer_id: string | null
  customer_name: string
  customer_code: string | null
  customer_po_number: string | null
  customer_purchase_order_id: string | null
  customer_po_reference: string | null
  customer_po_date: string | null
  customer_po_required_date: string | null
  order_date: string
  requested_delivery_date: string | null
  expiry_date: string | null
  /** The customer's PO expiry (informational; never cancels anything). */
  customer_po_expiry_date: string | null
  cancellation_source: string | null
  cancel_reason: string | null
  cancelled_at: string | null
  cancelled_by_name: string | null
  expiry_review_reason: string | null
  expiry_last_error: string | null
  order_status: string
  status: string
  priority: string | null
  warehouse_id: string | null
  warehouse_code: string | null
  warehouse_name: string | null
  material_warehouse_id: string | null
  owner_name: string | null
  created_at: string
  updated_at: string
  currency: string
  gross_total: number
  discount_total: number
  taxable_total: number
  freight_amount: number
  other_charges_amount: number
  gst_total: number
  grand_total: number
}
export interface FdLine {
  id: string
  sales_order_id: string
  line_no: number
  product_id: string
  sku: string
  product_name: string
  description: string | null
  unit: string
  ordered: number
  cancelled: number
  dispatched: number
  delivered: number
  returned: number
  unit_price: number | null
  discount_percent: number | null
  discount_amount: number | null
  taxable_value: number | null
  gst_rate: number | null
  gst_amount: number | null
  line_total: number | null
  currency: string
  requested_delivery_date: string | null
  reserved: number
  on_pick_list: number
  picked: number
  packed: number
  invoiced_posted: number
  material_reserved: { product_id: string; quantity: number }[]
}
export interface FdProduct {
  id: string
  sku: string
  product_name: string
  ean: string | null
  barcode: string | null
  product_type: string
  default_source_type: string
  base_unit: string
  whole_unit: boolean
  is_manufacturable: boolean | null
  product_image_path: string | null
  image_url: string | null
  lead_time_days: number | null
  preferred_supplier_name: string | null
}
export interface FdReservation {
  id: string
  reservation_number: string
  line_id: string
  product_id: string
  warehouse_code: string | null
  location_code: string | null
  quantity: number
  fulfilled: number
  released: number
  remaining: number
  status: string
  reserved_at: string
}
export interface FdFulfilment {
  id: string
  fulfilment_number: string
  sales_order_id: string
  status: string
  warehouse_code: string | null
  planned_dispatch_date: string | null
  dispatched_at: string | null
  carrier_name: string | null
  transport_mode: string | null
  vehicle_number: string | null
  lr_number: string | null
  tracking_number: string | null
  eway_bill_number: string | null
  delivery_reference: string | null
  document_references: string | null
  cancel_reason: string | null
  created_at: string
  lines: { line_id: string; product_id: string; to_pick: number; picked: number; packed: number; dispatched: number; delivered: number }[]
}
export interface FdProduction {
  id: string
  production_order_number: string
  finished_product_id: string
  sku: string
  product_name: string
  unit: string
  bom_code: string | null
  bom_version: number | null
  status: string
  priority: string | null
  planned_quantity: number
  completed_quantity: number
  rejected_quantity: number
  scrap_quantity: number
  planned_start_date: string | null
  actual_start_date: string | null
  target_completion_date: string | null
  actual_completion_date: string | null
  sales_order_id: string | null
  sales_order_line_id: string | null
  hold_reason: string | null
}
export interface FdBomItem {
  line_no: number
  component_product_id: string
  quantity_required: number
  unit: string
  wastage_percentage: number
  return_to_stock: boolean
  unit_matches: boolean
}
export interface FdBom {
  id: string
  product_id: string
  bom_code: string
  version: number
  output_quantity: number
  output_unit: string
  items: FdBomItem[]
}
export interface FdStock { product_id: string; warehouse_id: string; warehouse_code: string; on_hand: number; reserved: number; available: number }
export interface FdIncoming {
  product_id: string
  purchase_order_id: string
  po_number: string
  status: string
  supplier_name: string | null
  warehouse_id: string | null
  expected_delivery_date: string | null
  unit: string
  ordered: number
  accepted: number
  pending: number
}
export interface FdInvoice {
  id: string
  invoice_number: string | null
  status: string
  is_proforma: boolean
  invoice_date: string | null
  currency: string
  lines: { line_id: string; fulfilment_line_id: string | null; quantity: number; taxable_value: number }[]
}
export interface FdEvent {
  id: string
  sales_order_id: string
  event_type: string
  from_status: string | null
  to_status: string | null
  note: string | null
  details: Record<string, unknown> | null
  created_at: string
  actor_name: string | null
}
export interface FulfilmentData {
  as_of: string
  today: string
  access: { inventory: boolean; manufacturing: boolean; purchase: boolean; invoices: boolean }
  orders: FdOrder[]
  lines: FdLine[]
  products: FdProduct[]
  reservations: FdReservation[]
  fulfilments: FdFulfilment[]
  production: FdProduction[] | null
  boms: FdBom[] | null
  stock: FdStock[] | null
  incoming: FdIncoming[] | null
  invoices: FdInvoice[] | null
  events: FdEvent[]
  warehouses: { id: string; warehouse_code: string; warehouse_name: string; is_default: boolean }[]
  /** Unreserved outstanding demand of other open orders (outside the selection) per product and unit. */
  competing?: { product_id: string; unit: string; unreserved: number; orders: number; earliest_order_date: string | null }[]
}

// ---------------------------------------------------------------------------------------------------------------
// Quantities (the ERP rounding rules)
// ---------------------------------------------------------------------------------------------------------------
const r9 = (x: number) => Math.round(x * 1e9) / 1e9
/** 3 decimals, rounded half away from zero (the ERP's quantity precision). */
export const q3 = (x: number) => Math.round(r9(x) * 1000) / 1000
const ceil3 = (x: number) => Math.ceil(r9(x * 1000)) / 1000
const floor3 = (x: number) => Math.floor(r9(x * 1000)) / 1000
export const round2 = (x: number) => Math.round(r9(x) * 100) / 100
const num = (v: unknown) => (v === null || v === undefined || v === '' ? 0 : Number(v))
const pos = (x: number) => (x > 0 ? q3(x) : 0)

/** Component requirement for an output quantity, as private.bom_requirement_lines (total_requirement). */
export function bomRequirement(item: Pick<FdBomItem, 'quantity_required' | 'wastage_percentage'>, outputQuantity: number, bomOutput: number, wholeUnit: boolean): number {
  const qr = num(item.quantity_required)
  const w = num(item.wastage_percentage)
  if (outputQuantity <= 0) return 0
  if (wholeUnit) return Math.ceil(r9((qr * outputQuantity * (100 + w)) / (100 * bomOutput)))
  return ceil3((qr / bomOutput) * outputQuantity * (1 + w / 100))
}

// ---------------------------------------------------------------------------------------------------------------
// Supply pools (copy-on-write, so a trial allocation never changes the committed state)
// ---------------------------------------------------------------------------------------------------------------
class Pools {
  private used = new Map<string, number>()
  private readonly base: Map<string, number>
  private readonly parent: Pools | null
  constructor(base: Map<string, number>, parent: Pools | null = null) {
    this.base = base
    this.parent = parent
  }
  get(key: string): number {
    const parentLeft = this.parent ? this.parent.get(key) : (this.base.get(key) ?? 0)
    return pos(parentLeft - (this.used.get(key) ?? 0))
  }
  take(key: string, want: number): number {
    const got = Math.min(this.get(key), pos(want))
    if (got > 0) this.used.set(key, q3((this.used.get(key) ?? 0) + got))
    return q3(got)
  }
  child(): Pools { return new Pools(this.base, this) }
  /** Moves this trial's use into its parent. */
  commit(): void {
    if (!this.parent) return
    for (const [k, v] of this.used) this.parent.used.set(k, q3((this.parent.used.get(k) ?? 0) + v))
    this.used.clear()
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Planning
// ---------------------------------------------------------------------------------------------------------------
export type PlanningPriority = 'EXPIRY' | 'DELIVERY' | 'ORDER_DATE' | 'MANUAL'
export const PRIORITY_LABELS: Record<PlanningPriority, string> = {
  EXPIRY: 'Earliest expiry date first',
  DELIVERY: 'Earliest expected delivery date first',
  ORDER_DATE: 'Earliest order date first',
  MANUAL: 'Manual priority',
}

export type ShortageClass =
  | 'PURCHASE_REQUIRED' | 'MANUFACTURING_REQUIRED' | 'SUBASSEMBLY_MANUFACTURING' | 'PURCHASE_AND_MANUFACTURING'
  | 'PENDING_INCOMING_PURCHASE' | 'MANUAL_PLANNING'
export const SHORTAGE_CLASS_LABELS: Record<ShortageClass, string> = {
  PURCHASE_REQUIRED: 'Purchase required',
  MANUFACTURING_REQUIRED: 'Manufacturing required',
  SUBASSEMBLY_MANUFACTURING: 'Subassembly manufacturing required',
  PURCHASE_AND_MANUFACTURING: 'Purchase and manufacturing required',
  PENDING_INCOMING_PURCHASE: 'Pending incoming purchase',
  MANUAL_PLANNING: 'Requires manual planning',
}

export type LineStatus = 'CANCELLED' | 'FULFILLED' | 'READY_TO_DISPATCH' | 'IN_PRODUCTION' | 'STOCK_AVAILABLE' | 'TO_MANUFACTURE' | 'SHORTAGE' | 'NOT_ASSESSED'
export const LINE_STATUS_LABELS: Record<LineStatus, string> = {
  CANCELLED: 'Cancelled',
  FULFILLED: 'Fulfilled',
  READY_TO_DISPATCH: 'Ready to dispatch',
  IN_PRODUCTION: 'In production',
  STOCK_AVAILABLE: 'Free stock available (not reserved)',
  TO_MANUFACTURE: 'To be produced – materials available',
  SHORTAGE: 'Shortage',
  NOT_ASSESSED: 'Not assessed (no access)',
}

export interface ComponentNeed {
  product_id: string
  sku: string
  product_name: string
  unit: string
  level: number
  /** The subassembly this material is for (level 2 and below). */
  parent_sku: string | null
  /** Free stock (on hand - reserved) available when this line was planned. */
  free_available: number
  /** "Return to inventory" BOM line: needed on hand during production but not consumed; never a shortage. */
  returnable: boolean
  purchasable: boolean
  /** Shortage of a bought-in material (no BOM). */
  purchase_required: number
  /** Open purchase order quantity for it (null = no access). */
  incoming: number | null
  /** Required for the quantity still to be manufactured (manufacturable + short). */
  required: number
  /** This line's material reservations used. */
  line_reserved: number
  /** Free stock (on hand - reserved) used. */
  free_used: number
  /** Made from its own BOM (subassemblies). */
  made: number
  /** Still missing. */
  shortage: number
  has_bom: boolean
  unit_mismatch: boolean
}

export interface LinePlan {
  line: FdLine
  order: FdOrder
  product: FdProduct | null
  /** Position in the planning sequence (1 = served first). */
  sequence: number
  ordered: number
  cancelled: number
  fulfilled: number
  returned: number
  outstanding: number
  // confirmed
  reserved: number
  ready_to_dispatch: number
  allocated_production: number
  // estimates
  unreserved_stock: number
  unallocated_production: number
  manufacturable: number
  shortage: number
  not_assessed: number
  /** Outstanding not covered by finished goods or production: manufacturable + short (the quantity still to be made or bought). */
  to_produce: number
  has_bom: boolean
  bom: { id: string; bom_code: string; version: number } | null
  limiting_component: string | null
  components: ComponentNeed[]
  shortage_class: ShortageClass | null
  status: LineStatus
  fulfilment_pct: number | null
  free_stock_total: number | null
  incoming: number | null
  expected_receipt: string | null
  expected_completion: string | null
  unit_mismatch: boolean
  values: LineValues
  production_orders: FdProduction[]
  estimate_notes: string[]
  /** Unreserved demand for the same product on open orders outside this planning scope (they may compete for free stock). */
  competing: { unreserved: number; orders: number } | null
}

export interface LineValues {
  currency: string
  /** What the stored taxable value covered: the full ordered quantity (cancelled without re-pricing) or ordered - cancelled. */
  basis: 'ORIGINAL' | 'AFTER_CANCELLATION'
  /** Gross and discount of the original (full ordered) quantity. */
  gross: number
  discount: number
  /** Net value excluding GST after cancellations (ordered - cancelled) = fulfilled + outstanding. */
  net: number
  original: number
  fulfilled: number
  outstanding: number
  cancelled: number
  invoiced: number
  gst: number
  total_incl_gst: number
}

export interface AllocationStep {
  sequence: number
  sales_order_number: string
  line_no: number
  sku: string
  unit: string
  kind: 'RESERVED' | 'LINKED_PRODUCTION' | 'FREE_STOCK' | 'UNLINKED_PRODUCTION' | 'MANUFACTURE' | 'SHORTAGE' | 'NOT_ASSESSED'
  quantity: number
  confirmed: boolean
  detail: string
}

export interface ConsolidatedComponent {
  product_id: string
  sku: string
  product_name: string
  product_type: string
  unit: string
  level: number
  kind: 'SUBASSEMBLY' | 'MATERIAL'
  gross_requirement: number
  line_reserved: number
  free_available: number
  net_available_used: number
  net_shortage: number
  open_purchase: number
  open_manufacturing: number
  expected_incoming: string | null
  remaining_requirement: number
  action: 'NONE' | 'PURCHASE' | 'MANUFACTURE' | 'MANUAL'
  source_orders: string[]
  earliest_required: string | null
  unit_mismatch: boolean
}

export interface Plan {
  priority: PlanningPriority
  lines: LinePlan[]
  sequence: AllocationStep[]
  components: ConsolidatedComponent[] | null
  /** Data sections the user cannot see (estimates that depend on them are "not assessed"). */
  restricted: ('stock' | 'production' | 'boms' | 'incoming' | 'invoices')[]
}

const OPEN_PRODUCTION = (o: FdProduction) => o.status !== 'COMPLETED' && o.status !== 'CANCELLED'
const PURCHASABLE_TYPES = new Set(['RAW_MATERIAL', 'COMPONENT', 'OUTSOURCED_COMPONENT', 'PACKAGING_MATERIAL', 'CONSUMABLE', 'OTHER'])
const isPurchasable = (p: FdProduct | undefined) =>
  !!p && (p.default_source_type === 'OUTSOURCED' || p.default_source_type === 'HYBRID' || PURCHASABLE_TYPES.has(p.product_type))

/** Order in which lines receive unallocated supply. Orders without the date go after dated ones. */
export function orderLines(data: FulfilmentData, priority: PlanningPriority, manualOrder: string[] = []): FdLine[] {
  const orders = new Map(data.orders.map((o) => [o.id, o]))
  const key = (l: FdLine): (string | number)[] => {
    const o = orders.get(l.sales_order_id)!
    const date = priority === 'EXPIRY' ? o.expiry_date
      : priority === 'DELIVERY' ? (l.requested_delivery_date ?? o.requested_delivery_date)
        : priority === 'ORDER_DATE' ? o.order_date : null
    const manual = manualOrder.indexOf(o.id)
    return [
      priority === 'MANUAL' ? (manual < 0 ? Number.MAX_SAFE_INTEGER : manual) : 0,
      date ? 0 : 1, date ?? '', o.order_date, o.sales_order_number, l.line_no,
    ]
  }
  return [...data.lines].sort((a, b) => {
    const ka = key(a)
    const kb = key(b)
    for (let i = 0; i < ka.length; i++) {
      if (ka[i] < kb[i]) return -1
      if (ka[i] > kb[i]) return 1
    }
    return 0
  })
}

/** Taxable value of a quantity with the line's saved price and discount, as private.so_v2_price rounds it. */
export function lineNetFor(l: Pick<FdLine, 'unit_price' | 'discount_percent' | 'discount_amount'>, quantity: number): number {
  const gross = round2(quantity * num(l.unit_price))
  const disc = l.discount_percent !== null && l.discount_percent !== undefined ? round2((gross * num(l.discount_percent)) / 100) : Math.min(num(l.discount_amount), gross)
  return round2(gross - disc)
}

/**
 * Values excluding GST, from the line's saved price, discount and stored taxable value (never current Product Master prices).
 * The stored taxable value is the value of ordered - cancelled after an order edit (private.so_v2_price), but a cancellation
 * (manual or automatic expiry) does not re-price the line, so it can still be the value of the full ordered quantity.
 * Which one it is is detected from the saved price and discount; then
 *   original = fulfilled + cancelled + outstanding   (exactly; outstanding is the balancing figure)
 *   net (after cancellations) = fulfilled + outstanding
 * so cancelled value is never part of the outstanding value and never deducted twice.
 */
export function lineValues(l: FdLine, invoicedValue: number): LineValues {
  const ordered = q3(num(l.ordered))
  const cancelled = q3(Math.min(num(l.cancelled), ordered))
  const eff = q3(ordered - cancelled)
  const dispatched = Math.min(q3(num(l.dispatched)), eff)
  const stored = round2(num(l.taxable_value))
  let basis: LineValues['basis'] = 'AFTER_CANCELLATION'
  if (cancelled > 0 && Math.abs(stored - lineNetFor(l, eff)) > 0.01 && Math.abs(stored - lineNetFor(l, ordered)) <= 0.01) basis = 'ORIGINAL'
  let original: number
  let cancelledValue: number
  let net: number
  if (basis === 'ORIGINAL') {
    original = stored
    cancelledValue = ordered > 0 ? round2((stored * cancelled) / ordered) : 0
    net = round2(original - cancelledValue)
  } else {
    net = stored
    cancelledValue = cancelled <= 0 ? 0 : eff > 0 ? round2((cancelled * stored) / eff) : lineNetFor(l, cancelled)
    original = round2(net + cancelledValue)
  }
  const fulfilled = eff <= 0 ? 0 : dispatched >= eff ? net : round2((dispatched * net) / eff)
  const gross = round2(ordered * num(l.unit_price))
  const gst = basis === 'ORIGINAL' || (cancelled > 0 && eff <= 0) ? round2((net * num(l.gst_rate)) / 100) : round2(num(l.gst_amount))
  return {
    currency: l.currency || 'INR',
    basis,
    gross,
    discount: round2(gross - original),
    net,
    original,
    fulfilled,
    outstanding: round2(net - fulfilled),
    cancelled: cancelledValue,
    invoiced: round2(invoicedValue),
    gst,
    total_incl_gst: round2(net + gst),
  }
}

/**
 * Reconciles every line and plans unallocated supply once for all lines (planning simulation only: nothing is reserved,
 * allocated or changed).
 */
export function planFulfilment(data: FulfilmentData, opts: { priority?: PlanningPriority; manualOrder?: string[] } = {}): Plan {
  const priority = opts.priority ?? 'EXPIRY'
  const orders = new Map(data.orders.map((o) => [o.id, o]))
  const products = new Map(data.products.map((p) => [p.id, p]))
  const boms = data.boms ? new Map(data.boms.map((b) => [b.product_id, b])) : null
  const restricted: Plan['restricted'] = []
  if (!data.stock) restricted.push('stock')
  if (!data.production) restricted.push('production')
  if (!data.boms) restricted.push('boms')
  if (!data.incoming) restricted.push('incoming')
  if (!data.invoices) restricted.push('invoices')

  // Free stock per product and warehouse.
  const stockBase = new Map<string, number>()
  const warehousesOf = new Map<string, string[]>()
  for (const s of data.stock ?? []) {
    stockBase.set(`${s.product_id}|${s.warehouse_id}`, pos(num(s.available)))
    const list = warehousesOf.get(s.product_id) ?? []
    list.push(s.warehouse_id)
    warehousesOf.set(s.product_id, list)
  }
  const defaultWh = data.warehouses.find((w) => w.is_default)?.id
  for (const list of warehousesOf.values()) list.sort((a, b) => (a === defaultWh ? -1 : b === defaultWh ? 1 : 0))
  // Open production linked to no sales order, per product.
  const unlinkedBase = new Map<string, number>()
  for (const o of data.production ?? []) {
    if (!o.sales_order_line_id && !o.sales_order_id && OPEN_PRODUCTION(o)) {
      unlinkedBase.set(o.finished_product_id, q3((unlinkedBase.get(o.finished_product_id) ?? 0) + pos(num(o.planned_quantity) - num(o.completed_quantity))))
    }
  }
  // This order's material reservations, per line and component.
  const lineMatBase = new Map<string, number>()
  for (const l of data.lines) for (const m of l.material_reserved ?? []) lineMatBase.set(`${l.id}|${m.product_id}`, pos(num(m.quantity)))

  const stock = new Pools(stockBase)
  const unlinked = new Pools(unlinkedBase)
  const lineMat = new Pools(lineMatBase)
  const incomingBy = new Map<string, FdIncoming[]>()
  for (const i of data.incoming ?? []) incomingBy.set(i.product_id, [...(incomingBy.get(i.product_id) ?? []), i])
  const invoicedValue = new Map<string, number>()
  for (const inv of data.invoices ?? []) {
    if (inv.status !== 'ISSUED' || inv.is_proforma) continue
    for (const il of inv.lines) invoicedValue.set(il.line_id, (invoicedValue.get(il.line_id) ?? 0) + num(il.taxable_value))
  }

  const whList = (productId: string, wh: string | null) => (wh ? [wh] : (warehousesOf.get(productId) ?? []))
  const takeStock = (p: Pools, productId: string, wh: string | null, want: number) => {
    let got = 0
    for (const w of whList(productId, wh)) {
      if (got >= want) break
      got = q3(got + p.take(`${productId}|${w}`, want - got))
    }
    return got
  }

  /**
   * Tries to make `qty` of `productId` with its BOM from the pools (the line's material reservations at the first level,
   * then free stock; subassemblies from their own stock, then made). Returns the needs per component, or null when
   * something is missing (the pools then hold the partial use; callers use a child pool and drop it).
   */
  const newNeed = (item: FdBomItem, depth: number, parent: string | null): ComponentNeed => {
    const comp = products.get(item.component_product_id)
    return {
      product_id: item.component_product_id, sku: comp?.sku ?? '?', product_name: comp?.product_name ?? '', unit: item.unit, level: depth + 1, parent_sku: parent,
      required: 0, line_reserved: 0, free_available: 0, free_used: 0, made: 0, shortage: 0, has_bom: !!boms?.get(item.component_product_id),
      unit_mismatch: !item.unit_matches, returnable: !!item.return_to_stock, purchasable: isPurchasable(comp), purchase_required: 0, incoming: null,
    }
  }
  const freeOf = (p: Pools, productId: string, wh: string | null) => q3(whList(productId, wh).reduce((s, w) => s + p.get(`${productId}|${w}`), 0))

  /**
   * Tries to make `qty` of `productId` with its BOM from the pools (the line's material reservations at the first level, then
   * free stock; subassemblies from their own stock, then made from their components). Returnable components ("return to
   * inventory" BOM lines) are not consumed and never short (existing BOM rule). Returns false when something is missing
   * (callers use child pools and drop them). With `needs`, records the component picture instead: a short subassembly is
   * made as far as its components allow, and its missing materials are listed one level down.
   */
  const make = (p: Pools, mat: Pools, lineId: string, productId: string, qty: number, wh: string | null, depth: number, path: string[],
    needs: Map<string, ComponentNeed> | null, parent: string | null = null): boolean => {
    const bom = boms?.get(productId)
    if (!bom || qty <= 0) return qty <= 0
    let ok = true
    for (const item of bom.items) {
      const comp = products.get(item.component_product_id)
      const need = bomRequirement(item, qty, num(bom.output_quantity) || 1, comp?.whole_unit ?? false)
      const key = `${item.component_product_id}|${depth + 1}`
      const n = needs ? (needs.get(key) ?? newNeed(item, depth, parent)) : null
      if (n) {
        if (n.required === 0) n.free_available = freeOf(p, item.component_product_id, wh)
        n.required = q3(n.required + need)
        needs!.set(key, n)
      }
      if (item.return_to_stock) continue
      if (!item.unit_matches) { if (n) n.shortage = q3(n.shortage + need); ok = false; continue }
      let left = need
      const fromLine = depth === 0 ? mat.take(`${lineId}|${item.component_product_id}`, left) : 0
      left = q3(left - fromLine)
      const fromFree = takeStock(p, item.component_product_id, wh, left)
      left = q3(left - fromFree)
      let made = 0
      const canRecurse = left > 0 && !!boms?.get(item.component_product_id) && depth < 7 && !path.includes(item.component_product_id)
      if (canRecurse && !n) {
        const trial = p.child()
        if (make(trial, mat, lineId, item.component_product_id, left, wh, depth + 1, [...path, item.component_product_id], null)) {
          trial.commit()
          made = left
          left = 0
        }
      } else if (canRecurse && n) {
        // Materials for the whole subassembly quantity still to make, seen before any of it is made.
        make(p.child(), mat, lineId, item.component_product_id, left, wh, depth + 1, [...path, item.component_product_id], needs, comp?.sku ?? null)
        made = maxMake(p, mat, lineId, item.component_product_id, left, wh, depth + 1, [...path, item.component_product_id])
        if (made > 0) {
          const t = p.child()
          make(t, mat, lineId, item.component_product_id, made, wh, depth + 1, [...path, item.component_product_id], null)
          t.commit()
        }
        left = q3(left - made)
      }
      if (n) {
        n.line_reserved = q3(n.line_reserved + fromLine)
        n.free_used = q3(n.free_used + fromFree)
        n.made = q3(n.made + made)
        n.shortage = q3(n.shortage + left)
      }
      if (left > 0) ok = false
    }
    return ok
  }
  /** Largest quantity of `productId` (whole units for whole-unit products, else 3 decimals) that can be made, found by halving. */
  const maxMake = (p: Pools, mat: Pools, lineId: string, productId: string, upTo: number, wh: string | null, depth: number, path: string[]): number => {
    const whole = products.get(productId)?.whole_unit ?? true
    const stepSize = whole ? 1 : 0.001
    let lo = 0
    let hi = whole ? Math.floor(r9(upTo)) : floor3(upTo)
    while (hi - lo > stepSize / 2) {
      const mid = whole ? Math.ceil((lo + hi) / 2) : ceil3((lo + hi) / 2)
      if (make(p.child(), mat.child(), lineId, productId, mid, wh, depth, path, null)) lo = mid
      else hi = whole ? mid - 1 : q3(mid - 0.001)
    }
    return q3(lo)
  }

  const result: LinePlan[] = []
  const sequence: AllocationStep[] = []
  const sorted = orderLines(data, priority, opts.manualOrder)
  sorted.forEach((l, idx) => {
    const o = orders.get(l.sales_order_id)!
    const product = products.get(l.product_id) ?? null
    const ordered = q3(num(l.ordered))
    const cancelled = q3(num(l.cancelled))
    const fulfilled = q3(num(l.dispatched))
    const outstanding = pos(ordered - cancelled - fulfilled)
    const notes: string[] = []
    const linked = (data.production ?? []).filter((x) => x.sales_order_line_id === l.id)
    const reserved = Math.min(pos(num(l.reserved)), outstanding)
    let left = q3(outstanding - reserved)
    const allocated = Math.min(left, q3(linked.filter(OPEN_PRODUCTION).reduce((s, x) => s + pos(num(x.planned_quantity) - num(x.completed_quantity)), 0)))
    left = q3(left - allocated)
    const unitMismatch = !!product && product.base_unit !== l.unit
    const step = (kind: AllocationStep['kind'], quantity: number, confirmed: boolean, detail: string) => {
      if (quantity > 0) sequence.push({ sequence: idx + 1, sales_order_number: o.sales_order_number, line_no: l.line_no, sku: l.sku, unit: l.unit, kind, quantity, confirmed, detail })
    }
    step('RESERVED', reserved, true, 'Finished goods reserved for this line')
    step('LINKED_PRODUCTION', allocated, true, linked.filter(OPEN_PRODUCTION).map((x) => x.production_order_number).join(', '))

    let unreserved = 0
    let unlinkedProd = 0
    let manufacturable = 0
    let notAssessed = 0
    let shortage = 0
    const components: ComponentNeed[] = []
    let limiting: string | null = null
    const bom = boms?.get(l.product_id) ?? null
    const hasBom = !!bom
    if (left > 0 && unitMismatch) {
      notes.push(`The order unit (${l.unit}) differs from the stock unit (${product?.base_unit}); stock and BOM were not used.`)
    }
    if (left > 0 && !unitMismatch) {
      if (data.stock) {
        unreserved = takeStock(stock, l.product_id, o.warehouse_id, left)
        left = q3(left - unreserved)
        step('FREE_STOCK', unreserved, false, o.warehouse_code ? `Free stock in ${o.warehouse_code}` : 'Free stock (any warehouse)')
      }
      if (data.production && left > 0) {
        unlinkedProd = unlinked.take(l.product_id, left)
        left = q3(left - unlinkedProd)
        step('UNLINKED_PRODUCTION', unlinkedProd, false, 'Open production orders not linked to any sales order')
      }
      if (left > 0 && hasBom && data.stock) {
        manufacturable = maxMake(stock, lineMat, l.id, l.product_id, left, o.material_warehouse_id, 0, [l.product_id])
        // Component picture for everything still to make (the made part and the short part), seen before this line uses anything.
        const needs = new Map<string, ComponentNeed>()
        make(stock.child(), lineMat.child(), l.id, l.product_id, left, o.material_warehouse_id, 0, [l.product_id], needs)
        for (const c of needs.values()) {
          if (c.shortage > 0 && !c.has_bom && !c.returnable) {
            c.purchase_required = c.purchasable ? c.shortage : 0
            c.incoming = data.incoming ? q3((incomingBy.get(c.product_id) ?? []).reduce((s, i) => s + num(i.pending), 0)) : null
          }
        }
        components.push(...[...needs.values()].sort((a, b) => a.level - b.level || a.sku.localeCompare(b.sku)))
        if (manufacturable > 0) {
          const t = stock.child()
          const tm = lineMat.child()
          make(t, tm, l.id, l.product_id, manufacturable, o.material_warehouse_id, 0, [l.product_id], null)
          t.commit()
          tm.commit()
        }
        left = q3(left - manufacturable)
        step('MANUFACTURE', manufacturable, false, `Can be made with available components (${bom!.bom_code} v${bom!.version})`)
        if (left > 0) {
          const short = components.filter((c) => c.shortage > 0).sort((a, b) => b.shortage / (b.required || 1) - a.shortage / (a.required || 1))
          limiting = short[0]?.sku ?? null
        }
      }
      if (left > 0) {
        if (!data.stock || (!data.boms && !isPurchasable(product ?? undefined))) {
          notAssessed = left
          step('NOT_ASSESSED', left, false, !data.stock ? 'Stock is not visible to you' : 'BOMs are not visible to you')
        } else {
          shortage = left
          step('SHORTAGE', left, false, limiting ? `Limited by ${limiting}` : hasBom ? 'Components missing' : 'No stock and no BOM')
        }
        left = 0
      }
    } else if (left > 0) {
      notAssessed = left
      step('NOT_ASSESSED', left, false, 'Unit differs from the stock unit')
    }
    if (!data.production && outstanding > reserved) notes.push('Production orders are not visible to you: linked production is not shown.')
    if (unreserved > 0 || unlinkedProd > 0) {
      const comp = (data.competing ?? []).find((x) => x.product_id === l.product_id && x.unit === l.unit)
      notes.push(`Free stock and unlinked production are planning estimates for the selected orders only${comp ? `: ${q3(num(comp.unreserved))} ${l.unit} on ${comp.orders} other open order(s) is not reserved and may compete for the same stock` : ''}.`)
    }

    const incomingList = incomingBy.get(l.product_id) ?? []
    let shortageClass: ShortageClass | null = null
    if (shortage > 0) {
      const incomingQty = incomingList.reduce((s, i) => s + num(i.pending), 0)
      if (!hasBom) {
        if (incomingQty >= shortage) shortageClass = 'PENDING_INCOMING_PURCHASE'
        else if (isPurchasable(product ?? undefined)) shortageClass = 'PURCHASE_REQUIRED'
        else shortageClass = 'MANUAL_PLANNING'
      } else {
        const short = components.filter((c) => c.shortage > 0)
        if (short.some((c) => c.unit_mismatch)) shortageClass = 'MANUAL_PLANNING'
        else if (short.some((c) => c.has_bom)) shortageClass = 'SUBASSEMBLY_MANUFACTURING'
        else if (short.length && short.every((c) => (incomingBy.get(c.product_id) ?? []).reduce((s, i) => s + num(i.pending), 0) >= c.shortage)) shortageClass = 'PENDING_INCOMING_PURCHASE'
        else if (short.length && short.every((c) => isPurchasable(products.get(c.product_id)))) shortageClass = 'PURCHASE_AND_MANUFACTURING'
        else if (short.length) shortageClass = 'MANUAL_PLANNING'
        else shortageClass = 'MANUFACTURING_REQUIRED'
      }
    }
    const eff = q3(ordered - cancelled)
    const status: LineStatus = eff <= 0 ? 'CANCELLED' : outstanding <= 0 ? 'FULFILLED' : shortage > 0 ? 'SHORTAGE' : notAssessed > 0 ? 'NOT_ASSESSED'
      : manufacturable > 0 ? 'TO_MANUFACTURE' : unreserved + unlinkedProd > 0 ? 'STOCK_AVAILABLE' : allocated > 0 ? 'IN_PRODUCTION' : 'READY_TO_DISPATCH'
    const openLinked = linked.filter(OPEN_PRODUCTION)
    result.push({
      line: l, order: o, product, sequence: idx + 1,
      ordered, cancelled, fulfilled, returned: q3(num(l.returned)), outstanding,
      reserved, ready_to_dispatch: reserved, allocated_production: allocated,
      unreserved_stock: unreserved, unallocated_production: unlinkedProd, manufacturable, shortage, not_assessed: notAssessed,
      to_produce: q3(manufacturable + shortage),
      has_bom: hasBom, bom: bom ? { id: bom.id, bom_code: bom.bom_code, version: bom.version } : null,
      limiting_component: limiting, components, shortage_class: shortageClass, status,
      fulfilment_pct: eff > 0 ? Math.min(100, round2((fulfilled / eff) * 100)) : null,
      free_stock_total: data.stock ? q3((data.stock ?? []).filter((s) => s.product_id === l.product_id).reduce((s, x) => s + pos(num(x.available)), 0)) : null,
      incoming: data.incoming ? q3(incomingList.reduce((s, i) => s + num(i.pending), 0)) : null,
      expected_receipt: incomingList.map((i) => i.expected_delivery_date).filter((d): d is string => !!d).sort()[0] ?? null,
      expected_completion: openLinked.map((x) => x.target_completion_date).filter((d): d is string => !!d).sort().at(-1) ?? null,
      unit_mismatch: unitMismatch,
      values: lineValues(l, invoicedValue.get(l.id) ?? 0),
      production_orders: linked,
      estimate_notes: notes,
      competing: (() => {
        const c = (data.competing ?? []).find((x) => x.product_id === l.product_id && x.unit === l.unit)
        return c ? { unreserved: q3(num(c.unreserved)), orders: c.orders } : null
      })(),
    })
  })

  return { priority, lines: result, sequence, components: data.boms && data.stock ? consolidateComponents(data, result) : null, restricted }
}

/** Reconciliation check: ordered = fulfilled + cancelled + every outstanding part (per line). */
export function reconciles(p: LinePlan): boolean {
  const parts = p.fulfilled + p.cancelled + p.reserved + p.allocated_production + p.unreserved_stock + p.unallocated_production
    + p.manufacturable + p.shortage + p.not_assessed
  return Math.abs(q3(parts) - p.ordered) < 0.0005 || (p.fulfilled + p.cancelled > p.ordered && p.outstanding === 0)
}

// ---------------------------------------------------------------------------------------------------------------
// Consolidated BOM requirement (all selected orders together; each component netted once, multi-level)
// ---------------------------------------------------------------------------------------------------------------
export function consolidateComponents(data: FulfilmentData, lines: LinePlan[]): ConsolidatedComponent[] {
  const products = new Map(data.products.map((p) => [p.id, p]))
  const boms = new Map((data.boms ?? []).map((b) => [b.product_id, b]))
  // Low-level code: deepest level at which a product appears, so it is netted only after all its parents.
  const level = new Map<string, number>()
  const visit = (pid: string, depth: number, path: string[]) => {
    if (depth > 8 || path.includes(pid)) return
    if ((level.get(pid) ?? -1) >= depth && depth > 0) return
    if (depth > 0) level.set(pid, Math.max(level.get(pid) ?? 0, depth))
    for (const it of boms.get(pid)?.items ?? []) if (!it.return_to_stock) visit(it.component_product_id, depth + 1, [...path, pid])
  }
  for (const l of lines) if (l.to_produce > 0 && l.has_bom) visit(l.line.product_id, 0, [])

  const gross = new Map<string, number>()
  const sources = new Map<string, Set<string>>()
  const earliest = new Map<string, string>()
  const mismatch = new Set<string>()
  const lineReserved = new Map<string, number>()
  const addDemand = (pid: string, qty: number, src: Iterable<string>, date: string | null) => {
    gross.set(pid, q3((gross.get(pid) ?? 0) + qty))
    const s = sources.get(pid) ?? new Set<string>()
    for (const x of src) s.add(x)
    sources.set(pid, s)
    if (date && (!earliest.has(pid) || date < earliest.get(pid)!)) earliest.set(pid, date)
  }
  const explode = (parent: string, qty: number, src: Iterable<string>, date: string | null) => {
    const bom = boms.get(parent)
    if (!bom || qty <= 0) return
    for (const it of bom.items) {
      if (it.return_to_stock) continue // not consumed by production (existing BOM rule)
      const comp = products.get(it.component_product_id)
      if (!it.unit_matches) mismatch.add(it.component_product_id)
      addDemand(it.component_product_id, bomRequirement(it, qty, num(bom.output_quantity) || 1, comp?.whole_unit ?? false), src, date)
    }
  }
  // Level 0: finished products still to make (net of finished stock and production, as on the lines).
  for (const l of lines) {
    if (l.to_produce <= 0 || !l.has_bom) continue
    const date = l.line.requested_delivery_date ?? l.order.requested_delivery_date ?? l.order.expiry_date
    explode(l.line.product_id, l.to_produce, [l.order.sales_order_number], date)
    for (const m of l.line.material_reserved ?? []) lineReserved.set(m.product_id, q3((lineReserved.get(m.product_id) ?? 0) + num(m.quantity)))
  }
  const free = new Map<string, number>()
  for (const s of data.stock ?? []) free.set(s.product_id, q3((free.get(s.product_id) ?? 0) + pos(num(s.available))))
  const openMfg = new Map<string, number>()
  for (const o of data.production ?? []) {
    if (!o.sales_order_line_id && OPEN_PRODUCTION(o)) openMfg.set(o.finished_product_id, q3((openMfg.get(o.finished_product_id) ?? 0) + pos(num(o.planned_quantity) - num(o.completed_quantity))))
  }
  const incoming = new Map<string, { qty: number; date: string | null }>()
  for (const i of data.incoming ?? []) {
    const cur = incoming.get(i.product_id) ?? { qty: 0, date: null }
    cur.qty = q3(cur.qty + num(i.pending))
    if (i.expected_delivery_date && (!cur.date || i.expected_delivery_date < cur.date)) cur.date = i.expected_delivery_date
    incoming.set(i.product_id, cur)
  }

  const out: ConsolidatedComponent[] = []
  const maxLevel = Math.max(0, ...level.values())
  for (let lv = 1; lv <= maxLevel; lv++) {
    for (const [pid, lvl] of [...level.entries()].filter(([, x]) => x === lv)) {
      const req = gross.get(pid) ?? 0
      if (req <= 0) continue
      const p = products.get(pid)
      const reservedForLines = Math.min(lineReserved.get(pid) ?? 0, req)
      const freeAvail = free.get(pid) ?? 0
      const used = Math.min(freeAvail, q3(req - reservedForLines))
      const net = pos(req - reservedForLines - used)
      const hasBom = boms.has(pid)
      const mfg = hasBom ? Math.min(openMfg.get(pid) ?? 0, net) : 0
      const inc = incoming.get(pid)
      const toMake = hasBom ? pos(net - mfg) : 0
      if (toMake > 0) explode(pid, toMake, sources.get(pid) ?? [], earliest.get(pid) ?? null)
      const remaining = hasBom ? toMake : pos(net - (inc?.qty ?? 0))
      out.push({
        product_id: pid, sku: p?.sku ?? '?', product_name: p?.product_name ?? '', product_type: p?.product_type ?? '', unit: p?.base_unit ?? '',
        level: lvl, kind: hasBom ? 'SUBASSEMBLY' : 'MATERIAL',
        gross_requirement: req, line_reserved: q3(reservedForLines), free_available: q3(freeAvail), net_available_used: q3(used),
        net_shortage: net, open_purchase: inc?.qty ?? 0, open_manufacturing: mfg, expected_incoming: inc?.date ?? null,
        remaining_requirement: remaining,
        action: mismatch.has(pid) ? 'MANUAL' : remaining <= 0 ? 'NONE' : hasBom ? 'MANUFACTURE' : isPurchasable(p) ? 'PURCHASE' : 'MANUAL',
        source_orders: [...(sources.get(pid) ?? [])].sort(), earliest_required: earliest.get(pid) ?? null, unit_mismatch: mismatch.has(pid),
      })
    }
  }
  return out.sort((a, b) => a.level - b.level || a.sku.localeCompare(b.sku))
}

// ---------------------------------------------------------------------------------------------------------------
// Totals (per unit / currency: quantities in different units are never added together)
// ---------------------------------------------------------------------------------------------------------------
export type UnitTotals = Record<string, number>
export function byUnit(lines: LinePlan[], pick: (l: LinePlan) => number): UnitTotals {
  const t: UnitTotals = {}
  for (const l of lines) {
    const v = pick(l)
    if (!v) continue
    t[l.line.unit] = q3((t[l.line.unit] ?? 0) + v)
  }
  return t
}
export function byCurrency(lines: LinePlan[], pick: (v: LineValues) => number): Record<string, number> {
  const t: Record<string, number> = {}
  for (const l of lines) t[l.values.currency] = round2((t[l.values.currency] ?? 0) + pick(l.values))
  return t
}
export function formatUnitTotals(t: UnitTotals, fmt: (n: number) => string = (n) => String(n)): string {
  const keys = Object.keys(t).sort()
  return keys.length ? keys.map((u) => `${fmt(t[u])} ${u}`).join(' · ') : '0'
}

export interface Kpis {
  ordered: UnitTotals
  reserved: UnitTotals
  ready: UnitTotals
  in_production: UnitTotals
  unlinked_production: UnitTotals
  manufacturable: UnitTotals
  shortage: UnitTotals
  not_assessed: UnitTotals
  free_stock: UnitTotals
  fulfilled: UnitTotals
  outstanding: UnitTotals
  cancelled: UnitTotals
  /** Dispatched / (ordered - cancelled), per unit; null when nothing is left to fulfil. */
  fulfilment_pct: number | null
  values: {
    original: Record<string, number>
    discount: Record<string, number>
    net: Record<string, number>
    fulfilled: Record<string, number>
    outstanding: Record<string, number>
    cancelled: Record<string, number>
    invoiced: Record<string, number>
    gst: Record<string, number>
    total_incl_gst: Record<string, number>
  }
}

export function kpis(plan: Plan): Kpis {
  const L = plan.lines
  const eff = L.reduce((s, l) => s + (l.ordered - l.cancelled), 0)
  const fulfilledAll = L.reduce((s, l) => s + Math.min(l.fulfilled, Math.max(l.ordered - l.cancelled, 0)), 0)
  const sameUnit = new Set(L.map((l) => l.line.unit)).size <= 1
  const sameCurrency = new Set(L.map((l) => l.values.currency)).size <= 1
  // Mixed units: the value-weighted progress (one currency: money is comparable, pieces and kilograms are not). Mixed
  // units and currencies: no single percentage (shown per unit / currency instead).
  const netAll = L.reduce((s, l) => s + l.values.net, 0)
  const pct = eff <= 0 ? null : sameUnit ? round2((fulfilledAll / eff) * 100)
    : sameCurrency && netAll > 0 ? round2((L.reduce((s, l) => s + l.values.fulfilled, 0) / netAll) * 100) : null
  return {
    ordered: byUnit(L, (l) => l.ordered),
    reserved: byUnit(L, (l) => l.reserved),
    ready: byUnit(L, (l) => l.ready_to_dispatch),
    in_production: byUnit(L, (l) => l.allocated_production),
    unlinked_production: byUnit(L, (l) => l.unallocated_production),
    manufacturable: byUnit(L, (l) => l.manufacturable),
    shortage: byUnit(L, (l) => l.shortage),
    not_assessed: byUnit(L, (l) => l.not_assessed),
    free_stock: byUnit(L, (l) => l.unreserved_stock),
    fulfilled: byUnit(L, (l) => l.fulfilled),
    outstanding: byUnit(L, (l) => l.outstanding),
    cancelled: byUnit(L, (l) => l.cancelled),
    fulfilment_pct: pct === null ? null : Math.min(100, pct),
    values: {
      original: byCurrency(L, (v) => v.original),
      discount: byCurrency(L, (v) => v.discount),
      net: byCurrency(L, (v) => v.net),
      fulfilled: byCurrency(L, (v) => v.fulfilled),
      outstanding: byCurrency(L, (v) => v.outstanding),
      cancelled: byCurrency(L, (v) => v.cancelled),
      invoiced: byCurrency(L, (v) => v.invoiced),
      gst: byCurrency(L, (v) => v.gst),
      total_incl_gst: byCurrency(L, (v) => v.total_incl_gst),
    },
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Consolidated product view (identical product and unit across the selected orders)
// ---------------------------------------------------------------------------------------------------------------
export interface ProductGroup {
  key: string
  product_id: string
  sku: string
  product_name: string
  unit: string
  product: FdProduct | null
  lines: LinePlan[]
  ordered: number
  cancelled: number
  fulfilled: number
  outstanding: number
  reserved: number
  ready: number
  free_stock: number
  allocated_production: number
  unallocated_production: number
  manufacturable: number
  shortage: number
  not_assessed: number
  net_value: Record<string, number>
  fulfilled_value: Record<string, number>
  outstanding_value: Record<string, number>
  fulfilment_pct: number | null
}
export function groupByProduct(plan: Plan): ProductGroup[] {
  const groups = new Map<string, LinePlan[]>()
  for (const l of plan.lines) {
    // Identical product and unit; different currencies are never combined.
    const k = `${l.line.product_id}|${l.line.unit}|${l.values.currency}`
    groups.set(k, [...(groups.get(k) ?? []), l])
  }
  return [...groups.entries()].map(([key, ls]) => {
    const sum = (f: (l: LinePlan) => number) => q3(ls.reduce((s, l) => s + f(l), 0))
    const eff = sum((l) => l.ordered - l.cancelled)
    return {
      key, product_id: ls[0].line.product_id, sku: ls[0].line.sku, product_name: ls[0].line.product_name, unit: ls[0].line.unit, product: ls[0].product,
      lines: [...ls].sort((a, b) => a.sequence - b.sequence),
      ordered: sum((l) => l.ordered), cancelled: sum((l) => l.cancelled), fulfilled: sum((l) => l.fulfilled), outstanding: sum((l) => l.outstanding),
      reserved: sum((l) => l.reserved), ready: sum((l) => l.ready_to_dispatch), free_stock: sum((l) => l.unreserved_stock),
      allocated_production: sum((l) => l.allocated_production), unallocated_production: sum((l) => l.unallocated_production),
      manufacturable: sum((l) => l.manufacturable), shortage: sum((l) => l.shortage), not_assessed: sum((l) => l.not_assessed),
      net_value: byCurrency(ls, (v) => v.net), fulfilled_value: byCurrency(ls, (v) => v.fulfilled), outstanding_value: byCurrency(ls, (v) => v.outstanding),
      fulfilment_pct: eff > 0 ? Math.min(100, round2((sum((l) => Math.min(l.fulfilled, l.ordered - l.cancelled)) / eff) * 100)) : null,
    }
  }).sort((a, b) => a.sku.localeCompare(b.sku) || a.unit.localeCompare(b.unit))
}

// ---------------------------------------------------------------------------------------------------------------
// Cancellations and expiry
// ---------------------------------------------------------------------------------------------------------------
export interface CancellationRecord {
  sales_order_number: string
  sales_order_id: string
  date: string
  reason: string | null
  source: 'AUTO_EXPIRY' | 'MANUAL' | 'EDIT'
  reference: string
  by: string | null
  released: number | null
  lines: { line_no: number | null; sku: string; quantity: number | null }[]
}
export function cancellationRecords(data: FulfilmentData): CancellationRecord[] {
  const orders = new Map(data.orders.map((o) => [o.id, o]))
  const linesBySo = new Map<string, FdLine[]>()
  for (const l of data.lines) linesBySo.set(l.sales_order_id, [...(linesBySo.get(l.sales_order_id) ?? []), l])
  const out: CancellationRecord[] = []
  for (const e of data.events) {
    const o = orders.get(e.sales_order_id)
    if (!o) continue
    const d = (e.details ?? {}) as Record<string, unknown>
    if (e.event_type === 'CANCELLED') {
      const lines = Array.isArray(d.lines)
        ? (d.lines as Record<string, unknown>[]).map((x) => ({ line_no: Number(x.line_no), sku: String(x.sku ?? ''), quantity: num(x.cancelled_now) }))
        : (linesBySo.get(o.id) ?? []).filter((l) => num(l.cancelled) > 0).map((l) => ({ line_no: l.line_no, sku: l.sku, quantity: null }))
      out.push({
        sales_order_number: o.sales_order_number, sales_order_id: o.id, date: e.created_at, reason: e.note,
        source: d.source === 'AUTO_EXPIRY' ? 'AUTO_EXPIRY' : 'MANUAL', reference: `${o.sales_order_number} / ${e.id}`,
        by: e.actor_name ?? (d.source === 'AUTO_EXPIRY' ? 'System' : null), released: d.released_quantity === undefined ? null : num(d.released_quantity), lines,
      })
    } else if (e.event_type === 'EDITED') {
      const ch = Array.isArray(d.changes) ? (d.changes as Record<string, unknown>[]) : []
      const lines = ch.filter((c) => c.field === 'removed' || (c.field === 'quantity' && num(c.new) < num(c.old)))
        .map((c) => ({ line_no: c.line_no === undefined ? null : Number(c.line_no), sku: String(c.field === 'removed' ? c.old : ''), quantity: c.field === 'quantity' ? q3(num(c.old) - num(c.new)) : null }))
      if (lines.length) {
        out.push({ sales_order_number: o.sales_order_number, sales_order_id: o.id, date: e.created_at, reason: e.note, source: 'EDIT',
          reference: `${o.sales_order_number} / ${e.id}`, by: e.actor_name, released: null, lines })
      }
    }
  }
  return out
}

export interface ExpiryChange { sales_order_number: string; date: string; by: string | null; old: string | null; new: string | null; reason: string | null }
export function expiryHistory(data: FulfilmentData): ExpiryChange[] {
  const orders = new Map(data.orders.map((o) => [o.id, o]))
  const out: ExpiryChange[] = []
  for (const e of data.events) {
    if (e.event_type !== 'EDITED') continue
    const ch = Array.isArray(e.details?.changes) ? (e.details!.changes as Record<string, unknown>[]) : []
    for (const c of ch.filter((x) => x.field === 'expiry date')) {
      out.push({ sales_order_number: orders.get(e.sales_order_id)?.sales_order_number ?? '', date: e.created_at, by: e.actor_name,
        old: (c.old as string | null) ?? null, new: (c.new as string | null) ?? null, reason: e.note })
    }
  }
  return out
}

/** Days from today to the expiry date (negative = expired), or null. */
export function daysLeft(expiry: string | null, today: string): number | null {
  if (!expiry) return null
  const a = Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 1, Number(today.slice(8, 10)))
  const b = Date.UTC(Number(expiry.slice(0, 4)), Number(expiry.slice(5, 7)) - 1, Number(expiry.slice(8, 10)))
  return Math.round((b - a) / 86_400_000)
}
