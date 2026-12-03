// Product-wise fulfilment matrix: one row per order line (or per product across merged orders), search by product /
// SKU / EAN, status filter, sorting, column visibility, sticky header, paging, expandable rows and links to the records.
import { ChevronDown, ChevronRight, Columns3, Search } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'

import { usePermissions } from '@/auth/use-permissions'
import { PaginationBar } from '@/components/common/pagination-bar'
import { StatusBadge } from '@/components/common/status-badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import {
  LINE_STATUS_LABELS, SHORTAGE_CLASS_LABELS, groupByProduct,
  type FulfilmentData, type LinePlan, type LineStatus, type Plan, type ProductGroup,
} from '@/features/sales/fulfilment/fulfilment-model'
import { useProductImages } from '@/features/products/product-image-hooks'
import { formatDate } from '@/lib/format'
import { cn } from '@/lib/utils'

const qty = (n: number | null | undefined) => (n === null || n === undefined ? '—' : new Intl.NumberFormat('en-IN', { maximumFractionDigits: 3 }).format(n))
const money = (n: number, c = 'INR') => new Intl.NumberFormat('en-IN', { style: 'currency', currency: c || 'INR', maximumFractionDigits: 2 }).format(n)

/** A matrix row: one order line, or one product (same Product Master ID and unit) across the merged orders. */
interface MRow {
  key: string
  lines: LinePlan[]
  productId: string
  sku: string
  name: string
  ean: string | null
  unit: string
  imageRef: { id: string; product_image_path: string | null; image_url: string | null }
  ordered: number; cancelled: number; fulfilled: number; outstanding: number; reserved: number; ready: number; free: number
  production: number; unlinked: number; toProduce: number; manufacturable: number; shortage: number; purchase: number; mfg: number
  incoming: number | null; expectedCompletion: string | null; expectedReceipt: string | null; expiry: string | null; poExpiry: string | null
  unitPrice: number | null; currency: string; value: number; originalValue: number; cancelledValue: number; fulfilledValue: number; outstandingValue: number; pct: number | null
  competing: number | null
  status: LineStatus; orderLabel: string
}

const STATUS_TONE: Record<LineStatus, 'success' | 'info' | 'warning' | 'danger' | 'neutral' | 'outsourced'> = {
  CANCELLED: 'neutral', FULFILLED: 'success', READY_TO_DISPATCH: 'success', IN_PRODUCTION: 'outsourced', STOCK_AVAILABLE: 'info',
  TO_MANUFACTURE: 'warning', SHORTAGE: 'danger', NOT_ASSESSED: 'neutral',
}
const WORST: LineStatus[] = ['SHORTAGE', 'NOT_ASSESSED', 'TO_MANUFACTURE', 'STOCK_AVAILABLE', 'IN_PRODUCTION', 'READY_TO_DISPATCH', 'FULFILLED', 'CANCELLED']

function fromLines(key: string, ls: LinePlan[], orderLabel: string): MRow {
  const s = (f: (l: LinePlan) => number) => Math.round(ls.reduce((a, l) => a + f(l), 0) * 1000) / 1000
  const first = ls[0]
  const eff = s((l) => l.ordered - l.cancelled)
  const dates = (f: (l: LinePlan) => string | null) => ls.map(f).filter((x): x is string => !!x).sort()
  return {
    key, lines: ls, productId: first.line.product_id, sku: first.line.sku, name: first.line.product_name, ean: first.product?.ean ?? null, unit: first.line.unit,
    imageRef: { id: first.line.product_id, product_image_path: first.product?.product_image_path ?? null, image_url: first.product?.image_url ?? null },
    ordered: s((l) => l.ordered), cancelled: s((l) => l.cancelled), fulfilled: s((l) => l.fulfilled), outstanding: s((l) => l.outstanding),
    reserved: s((l) => l.reserved), ready: s((l) => l.ready_to_dispatch), free: s((l) => l.unreserved_stock), production: s((l) => l.allocated_production),
    unlinked: s((l) => l.unallocated_production), toProduce: s((l) => l.to_produce), manufacturable: s((l) => l.manufacturable), shortage: s((l) => l.shortage),
    purchase: s((l) => (l.has_bom ? 0 : l.shortage)), mfg: s((l) => (l.has_bom ? l.to_produce : 0)),
    incoming: first.incoming, expectedCompletion: dates((l) => l.expected_completion).at(-1) ?? null, expectedReceipt: dates((l) => l.expected_receipt)[0] ?? null,
    expiry: dates((l) => l.order.expiry_date)[0] ?? null, poExpiry: dates((l) => l.order.customer_po_expiry_date)[0] ?? null, unitPrice: ls.length === 1 ? Number(first.line.unit_price ?? 0) : null, currency: first.values.currency,
    value: s((l) => l.values.net), originalValue: s((l) => l.values.original), cancelledValue: s((l) => l.values.cancelled),
    competing: first.competing ? first.competing.unreserved : null, fulfilledValue: s((l) => l.values.fulfilled), outstandingValue: s((l) => l.values.outstanding),
    pct: eff > 0 ? Math.min(100, Math.round((s((l) => Math.min(l.fulfilled, l.ordered - l.cancelled)) / eff) * 1000) / 10) : null,
    status: WORST.find((st) => ls.some((l) => l.status === st)) ?? first.status, orderLabel,
  }
}

interface Col { id: string; label: string; num?: boolean; est?: boolean; sort: (r: MRow) => string | number | null; cell: (r: MRow) => React.ReactNode; defaultOn?: boolean }

export function FulfilmentMatrix({ plan, data, consolidated, onOpen, onFilteredChange }: {
  plan: Plan; data: FulfilmentData; consolidated: boolean
  onOpen: (title: string, lines: LinePlan[]) => void
  onFilteredChange?: (lineIds: string[]) => void
}) {
  const { has } = usePermissions()
  const rows: MRow[] = useMemo(() => consolidated
    ? groupByProduct(plan).map((g: ProductGroup) => fromLines(g.key, g.lines, g.lines.map((l) => l.order.sales_order_number).join(', ')))
    : plan.lines.map((l) => fromLines(l.line.id, [l], `${l.order.sales_order_number} · ${l.line.line_no}`)), [plan, consolidated])
  const images = useProductImages(useMemo(() => [...new Map(rows.map((r) => [r.productId, r.imageRef])).values()], [rows]))
  const [term, setTerm] = useState('')
  const [status, setStatus] = useState<'all' | LineStatus>('all')
  const [sort, setSort] = useState<{ id: string; dir: 1 | -1 }>({ id: 'sequence', dir: 1 })
  const [page, setPage] = useState(0)
  const [pageSize, setPageSize] = useState(50)
  const [expanded, setExpanded] = useState<Set<string>>(new Set())

  const link = (to: string, text: React.ReactNode, perm: Parameters<typeof has>[0]) => (has(perm) ? <Link className="text-primary hover:underline" to={to}>{text}</Link> : text)
  const est = (v: number) => <span className={v > 0 ? 'text-blue-700 italic' : ''} title="Estimate">{qty(v)}</span>
  const cols: Col[] = [
    { id: 'image', label: 'Image', sort: () => null, defaultOn: true, cell: (r) => (images.get(r.productId) ? <img src={images.get(r.productId)!} alt="" className="size-8 rounded object-cover" loading="lazy" /> : <span className="block size-8 rounded bg-muted" />) },
    { id: 'product', label: 'Product', sort: (r) => r.name, defaultOn: true, cell: (r) => <span className="block max-w-56"><span className="block truncate font-medium" title={r.name}>{link(`/products/${r.productId}`, r.name, 'products.read')}</span><span className="block text-xs text-muted-foreground">{r.orderLabel}</span></span> },
    { id: 'sku', label: 'SKU', sort: (r) => r.sku, defaultOn: true, cell: (r) => <span className="font-mono text-xs">{r.sku}</span> },
    { id: 'ean', label: 'EAN', sort: (r) => r.ean, cell: (r) => <span className="font-mono text-xs">{r.ean ?? '—'}</span> },
    { id: 'unit', label: 'UOM', sort: (r) => r.unit, defaultOn: true, cell: (r) => r.unit },
    { id: 'ordered', label: 'Ordered', num: true, sort: (r) => r.ordered, defaultOn: true, cell: (r) => qty(r.ordered) },
    { id: 'cancelled', label: 'Cancelled', num: true, sort: (r) => r.cancelled, defaultOn: true, cell: (r) => qty(r.cancelled) },
    { id: 'fulfilled', label: 'Fulfilled', num: true, sort: (r) => r.fulfilled, defaultOn: true, cell: (r) => qty(r.fulfilled) },
    { id: 'outstanding', label: 'Outstanding', num: true, sort: (r) => r.outstanding, defaultOn: true, cell: (r) => <span className="font-medium">{qty(r.outstanding)}</span> },
    { id: 'reserved', label: 'Reserved', num: true, sort: (r) => r.reserved, defaultOn: true, cell: (r) => qty(r.reserved) },
    { id: 'ready', label: 'Ready to dispatch', num: true, sort: (r) => r.ready, cell: (r) => qty(r.ready) },
    { id: 'free', label: 'Free FG (est.)', num: true, est: true, sort: (r) => r.free, defaultOn: true, cell: (r) => est(r.free) },
    { id: 'production', label: 'Active production', num: true, sort: (r) => r.production, defaultOn: true, cell: (r) => qty(r.production) },
    { id: 'unlinked', label: 'Unlinked production (est.)', num: true, est: true, sort: (r) => r.unlinked, cell: (r) => est(r.unlinked) },
    { id: 'toProduce', label: 'To be produced', num: true, sort: (r) => r.toProduce, cell: (r) => qty(r.toProduce) },
    { id: 'manufacturable', label: 'Manufacturable (est.)', num: true, est: true, sort: (r) => r.manufacturable, defaultOn: true, cell: (r) => est(r.manufacturable) },
    { id: 'shortage', label: 'Shortage', num: true, sort: (r) => r.shortage, defaultOn: true, cell: (r) => <span className={r.shortage > 0 ? 'font-medium text-red-700' : ''}>{qty(r.shortage)}</span> },
    { id: 'purchase', label: 'Purchase req.', num: true, sort: (r) => r.purchase, cell: (r) => qty(r.purchase) },
    { id: 'mfg', label: 'Manufacturing req.', num: true, sort: (r) => r.mfg, cell: (r) => qty(r.mfg) },
    { id: 'incoming', label: 'Incoming', num: true, sort: (r) => r.incoming, cell: (r) => (data.incoming ? qty(r.incoming) : <span className="text-muted-foreground">No access</span>) },
    { id: 'completion', label: 'Expected completion', sort: (r) => r.expectedCompletion, cell: (r) => (r.expectedCompletion ? formatDate(r.expectedCompletion) : '—') },
    { id: 'receipt', label: 'Expected receipt', sort: (r) => r.expectedReceipt, cell: (r) => (r.expectedReceipt ? formatDate(r.expectedReceipt) : '—') },
    { id: 'competing', label: 'Unreserved demand, other orders', num: true, sort: (r) => r.competing, cell: (r) => <span title="Open orders outside this selection without a reservation; they may compete for free stock">{qty(r.competing ?? 0)}</span> },
    { id: 'expiry', label: 'SO expiry', sort: (r) => r.expiry, defaultOn: true, cell: (r) => (r.expiry ? formatDate(r.expiry) : '—') },
    { id: 'poExpiry', label: 'Customer PO expiry', sort: (r) => r.poExpiry, cell: (r) => (r.poExpiry ? formatDate(r.poExpiry) : '—') },
    { id: 'price', label: 'Unit price', num: true, sort: (r) => r.unitPrice, cell: (r) => (r.unitPrice === null ? '—' : money(r.unitPrice, r.currency)) },
    { id: 'ovalue0', label: 'Original value', num: true, sort: (r) => r.originalValue, cell: (r) => money(r.originalValue, r.currency) },
    { id: 'cvalue', label: 'Cancelled value', num: true, sort: (r) => r.cancelledValue, cell: (r) => money(r.cancelledValue, r.currency) },
    { id: 'value', label: 'Net value excl. GST', num: true, sort: (r) => r.value, defaultOn: true, cell: (r) => money(r.value, r.currency) },
    { id: 'fvalue', label: 'Fulfilled value', num: true, sort: (r) => r.fulfilledValue, cell: (r) => money(r.fulfilledValue, r.currency) },
    { id: 'ovalue', label: 'Outstanding value', num: true, sort: (r) => r.outstandingValue, cell: (r) => money(r.outstandingValue, r.currency) },
    { id: 'pct', label: 'Fulfilment %', num: true, sort: (r) => r.pct, defaultOn: true, cell: (r) => (r.pct === null ? '—' : `${r.pct}%`) },
    { id: 'status', label: 'Status', sort: (r) => WORST.indexOf(r.status), defaultOn: true, cell: (r) => <StatusBadge label={LINE_STATUS_LABELS[r.status]} tone={STATUS_TONE[r.status]} /> },
    { id: 'action', label: 'Action', sort: () => null, defaultOn: true, cell: (r) => <Button size="sm" variant="outline" onClick={() => onOpen(`${r.sku} — ${r.name}`, r.lines)} data-testid="fd-row-open">Details</Button> },
  ]
  const [visible, setVisible] = useState<Set<string>>(() => new Set(cols.filter((c) => c.defaultOn).map((c) => c.id)))
  const shown = cols.filter((c) => visible.has(c.id))

  const q = term.trim().toLowerCase()
  const filtered = rows.filter((r) => (status === 'all' || r.lines.some((l) => l.status === status))
    && (!q || r.sku.toLowerCase().includes(q) || r.name.toLowerCase().includes(q) || (r.ean ?? '').includes(q) || r.orderLabel.toLowerCase().includes(q)))
  const col = cols.find((c) => c.id === sort.id)
  const sorted = col ? [...filtered].sort((a, b) => {
    const x = col.sort(a)
    const y = col.sort(b)
    if (x === y) return 0
    if (x === null) return 1
    if (y === null) return -1
    return (x < y ? -1 : 1) * sort.dir
  }) : filtered
  const pageRows = sorted.slice(page * pageSize, (page + 1) * pageSize)
  const filteredKey = filtered.flatMap((r) => r.lines.map((l) => l.line.id)).join(',')
  useEffect(() => { onFilteredChange?.(filteredKey ? filteredKey.split(',') : []) }, [filteredKey, onFilteredChange])

  return (
    <Card data-testid="fd-matrix">
      <CardHeader>
        <div>
          <CardTitle>{consolidated ? 'Consolidated product view' : 'Product-wise fulfilment matrix'}</CardTitle>
          <CardDescription>{consolidated ? 'Identical products combined across the selected orders; expand a row for the order-level allocation.' : 'One row per order line; expand for components, production, reservations and dispatches.'} Blue italics = estimate.</CardDescription>
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative w-72"><Search aria-hidden className="absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input aria-label="Search products" className="pl-9" placeholder="Product, SKU or EAN" value={term} onChange={(e) => { setTerm(e.target.value); setPage(0) }} data-testid="fd-matrix-search" /></div>
          <Select value={status} onValueChange={(v) => { setStatus(v as 'all' | LineStatus); setPage(0) }}>
            <SelectTrigger aria-label="Status filter" className="w-60" data-testid="fd-matrix-status"><SelectValue /></SelectTrigger>
            <SelectContent><SelectItem value="all">All statuses</SelectItem>{(Object.keys(LINE_STATUS_LABELS) as LineStatus[]).map((s) => <SelectItem key={s} value={s}>{LINE_STATUS_LABELS[s]}</SelectItem>)}</SelectContent>
          </Select>
          <Popover>
            <PopoverTrigger asChild><Button variant="outline" data-testid="fd-matrix-columns"><Columns3 /> Columns ({visible.size})</Button></PopoverTrigger>
            <PopoverContent className="max-h-80 w-64 overflow-y-auto">
              <div className="space-y-1">
                {cols.map((c) => (
                  <label key={c.id} className="flex items-center gap-2 text-sm">
                    <Checkbox checked={visible.has(c.id)} aria-label={c.label} onCheckedChange={() => setVisible((v) => { const n = new Set(v); if (n.has(c.id)) n.delete(c.id); else n.add(c.id); return n })} />{c.label}
                  </label>
                ))}
              </div>
            </PopoverContent>
          </Popover>
          <span className="text-xs text-muted-foreground" data-testid="fd-matrix-count">{filtered.length} of {rows.length} rows</span>
        </div>
        <div className="max-h-[70vh] overflow-auto rounded-md border">
          <table className="w-full text-sm">
            <thead className="sticky top-0 z-10 bg-muted text-xs">
              <tr>
                <th className="w-8 p-2" />
                {shown.map((c) => (
                  <th key={c.id} className={cn('p-2 font-medium whitespace-nowrap', c.num ? 'text-right' : 'text-left', c.est && 'text-blue-800 italic')}
                    aria-sort={sort.id === c.id ? (sort.dir === 1 ? 'ascending' : 'descending') : 'none'}>
                    {c.id === 'image' || c.id === 'action' ? c.label : (
                      <button type="button" className="hover:underline" onClick={() => setSort((s) => ({ id: c.id, dir: s.id === c.id ? (s.dir === 1 ? -1 : 1) : 1 }))}>
                        {c.label}{sort.id === c.id ? (sort.dir === 1 ? ' ▲' : ' ▼') : ''}
                      </button>
                    )}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {pageRows.length === 0 && <tr><td colSpan={shown.length + 1} className="p-6 text-center text-muted-foreground">No products match.</td></tr>}
              {pageRows.map((r) => {
                const isOpen = expanded.has(r.key)
                return (
                  <FragmentRow key={r.key} r={r} isOpen={isOpen} shown={shown} data={data} consolidated={consolidated}
                    toggle={() => setExpanded((e) => { const n = new Set(e); if (n.has(r.key)) n.delete(r.key); else n.add(r.key); return n })} />
                )
              })}
            </tbody>
          </table>
        </div>
        <PaginationBar page={page} pageSize={pageSize} total={sorted.length} onPageChange={setPage} onPageSizeChange={(s) => { setPageSize(s); setPage(0) }} />
      </CardContent>
    </Card>
  )
}

function FragmentRow({ r, isOpen, shown, data, consolidated, toggle }: { r: MRow; isOpen: boolean; shown: Col[]; data: FulfilmentData; consolidated: boolean; toggle: () => void }) {
  const { has } = usePermissions()
  return (
    <>
      <tr className={cn('border-t align-top', r.shortage > 0 && 'bg-red-50/40')} data-testid="fd-matrix-row">
        <td className="p-2"><button type="button" aria-expanded={isOpen} aria-label={`${isOpen ? 'Collapse' : 'Expand'} ${r.sku}`} onClick={toggle}>{isOpen ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}</button></td>
        {shown.map((c) => <td key={c.id} className={cn('p-2', c.num && 'text-right tabular-nums', c.id !== 'product' && 'whitespace-nowrap')}>{c.cell(r)}</td>)}
      </tr>
      {isOpen && (
        <tr className="bg-muted/30" data-testid="fd-matrix-expanded">
          <td />
          <td colSpan={shown.length} className="space-y-3 p-3 text-xs">
            {r.lines.map((l) => (
              <div key={l.line.id} className="space-y-1.5 rounded-md border bg-background p-2">
                <p className="font-medium">
                  {has('sales_orders.read') ? <Link className="text-primary hover:underline" to={`/sales/orders/${l.order.id}`}>{l.order.sales_order_number}</Link> : l.order.sales_order_number}
                  {' '}line {l.line.line_no}{l.order.customer_po_number ? ` · PO ${l.order.customer_po_number}` : ''} · {l.order.customer_name}
                  {consolidated && <span className="ml-2 text-muted-foreground">planning #{l.sequence}</span>}
                </p>
                <p className="tabular-nums">
                  Ordered {qty(l.ordered)} = dispatched {qty(l.fulfilled)} + cancelled {qty(l.cancelled)} + reserved {qty(l.reserved)} + linked production {qty(l.allocated_production)}
                  {' '}+ <i className="text-blue-700">free stock {qty(l.unreserved_stock)} + unlinked production {qty(l.unallocated_production)} + can be made {qty(l.manufacturable)}</i>
                  {' '}+ shortage {qty(l.shortage)}{l.not_assessed > 0 ? ` + not assessed ${qty(l.not_assessed)}` : ''} {l.line.unit}
                </p>
                {l.shortage_class && <p className="text-red-700">{SHORTAGE_CLASS_LABELS[l.shortage_class]}{l.limiting_component ? ` · limited by ${l.limiting_component}` : ''}</p>}
                {l.estimate_notes.map((n) => <p key={n} className="text-amber-800">{n}</p>)}
                {l.bom && <p>BOM {l.bom.bom_code} v{l.bom.version}</p>}
                {l.components.length > 0 && (
                  <table className="w-full">
                    <thead className="text-muted-foreground"><tr><th className="text-left">Component</th><th className="text-left">Type</th><th className="text-right">Required</th><th className="text-right">Reserved for line</th><th className="text-right">Available</th><th className="text-right">Free used (est.)</th><th className="text-right">Made from components (est.)</th><th className="text-right">Shortage</th><th className="text-right">Purchase req.</th><th className="text-right">Incoming</th></tr></thead>
                    <tbody>{l.components.map((c) => (
                      <tr key={`${c.product_id}|${c.level}`} className="border-t">
                        <td style={{ paddingLeft: `${(c.level - 1) * 14}px` }}>{c.level > 1 && <span className="text-muted-foreground">↳ for {c.parent_sku}: </span>}{has('products.read') ? <Link className="text-primary hover:underline" to={`/products/${c.product_id}`}>{c.sku}</Link> : c.sku} {c.product_name}{c.unit_mismatch ? ' (unit differs)' : ''}</td>
                        <td>{c.returnable ? 'Returnable (not consumed)' : c.has_bom ? 'Subassembly' : c.purchasable ? 'Bought-in' : 'In-house'}</td>
                        <td className="text-right tabular-nums">{qty(c.required)} {c.unit}</td><td className="text-right tabular-nums">{qty(c.line_reserved)}</td>
                        <td className="text-right tabular-nums">{qty(c.free_available)}</td>
                        <td className="text-right text-blue-700 italic tabular-nums">{qty(c.free_used)}</td><td className="text-right text-blue-700 italic tabular-nums">{c.has_bom ? qty(c.made) : '—'}</td>
                        <td className={cn('text-right tabular-nums', c.shortage > 0 && !c.returnable && 'font-medium text-red-700')}>{c.returnable ? '—' : qty(c.shortage)}</td>
                        <td className="text-right tabular-nums">{c.purchase_required > 0 ? qty(c.purchase_required) : '—'}</td>
                        <td className="text-right tabular-nums">{c.incoming === null ? (c.purchase_required > 0 ? 'No access' : '—') : qty(c.incoming)}</td>
                      </tr>
                    ))}</tbody>
                  </table>
                )}
                {l.production_orders.length > 0 && (
                  <p>Production: {l.production_orders.map((o, i) => <span key={o.id}>{i > 0 && ', '}{has('manufacturing.read') ? <Link className="text-primary hover:underline" to={`/production/orders/${o.id}`}>{o.production_order_number}</Link> : o.production_order_number} ({o.status.toLowerCase().replace(/_/g, ' ')}, {qty(o.completed_quantity)}/{qty(o.planned_quantity)}{o.target_completion_date ? `, target ${formatDate(o.target_completion_date)}` : ''})</span>)}</p>
                )}
                <p className="flex flex-wrap gap-3">
                  {has('inventory.read') && <Link className="text-primary hover:underline" to={`/inventory/stock/${l.line.product_id}`}>Stock of this product</Link>}
                  {data.fulfilments.some((f) => f.lines.some((x) => x.line_id === l.line.id)) && has('sales_orders.read') && <Link className="text-primary hover:underline" to={`/sales/orders/${l.order.id}`}>Dispatches</Link>}
                  {(data.incoming ?? []).filter((i) => i.product_id === l.line.product_id).map((i) => (has('purchases.read') ? <Link key={i.purchase_order_id} className="text-primary hover:underline" to={`/purchase-orders/${i.purchase_order_id}`}>{i.po_number} ({qty(i.pending)} pending)</Link> : <span key={i.purchase_order_id}>{i.po_number}</span>))}
                </p>
              </div>
            ))}
          </td>
        </tr>
      )}
    </>
  )
}
