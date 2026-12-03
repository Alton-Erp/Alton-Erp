// Fulfilment dashboard dialogs: drill-down records behind a card or chart segment, the export dialog and the merge
// (consolidated planning) dialog. Nothing here changes data.
import { Download, FileSpreadsheet, FileText, Loader2, Search } from 'lucide-react'
import { useMemo, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'

import { usePermissions } from '@/auth/use-permissions'
import { DataTable, type DataTableColumn } from '@/components/common/data-table'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import {
  SCOPE_LABELS, SECTIONS, buildTables, cellText, exportFulfilment, exportTables, scopeLines, sectionsForScope,
  type ExportContext, type ExportFormat, type ExportScope, type ExportTable, type SectionId,
} from '@/features/sales/fulfilment/fulfilment-export'
import type { LinePlan } from '@/features/sales/fulfilment/fulfilment-model'
import { ORDER_FULFILMENT_LABELS } from '@/features/sales/sales-model'
import { useAsync } from '@/hooks/use-async'
import { useDebouncedValue } from '@/hooks/use-debounced-value'
import { describeDataError } from '@/lib/errors'
import { formatDate } from '@/lib/format'
import { fetchOrdersPage, type OrderStatusFilter } from '@/services/sales'
import type { SalesOrderListRow } from '@/types/database-sales'

type Row = Record<string, string | number | null> & { __i: number }

/** Links from a cell to the existing record, only where the user can open it. */
function useCellLink() {
  const { has } = usePermissions()
  return (key: string, r: Row): string | null => {
    if ((key === 'sales_order' || key === 'sales_order_number' || key === 'consignment') && r._so_id && has('sales_orders.read')) return `/sales/orders/${r._so_id}`
    if (key === 'production_order' && r._prod_id && has('manufacturing.read')) return `/production/orders/${r._prod_id}`
    if (key === 'po_number' && r._po_id && has('purchases.read')) return `/purchase-orders/${r._po_id}`
    if ((key === 'sku' || key === 'component') && r._product_id && has('products.read')) return `/products/${r._product_id}`
    return null
  }
}

const NUMERIC = new Set(['qty', 'est', 'money', 'int', 'pct'])

export function TableView({ table, pageSize = 25 }: { table: ExportTable; pageSize?: number }) {
  const link = useCellLink()
  const [order, setOrder] = useState('all')
  const data: Row[] = table.rows.map((r, i) => ({ ...r, __i: i })).filter((r) => table.flags[r.__i] !== 'total')
  const totals = table.rows.filter((_, i) => table.flags[i] === 'total')
  const orders = [...new Set(data.map((r) => String(r.sales_order ?? r.sales_order_number ?? '')).filter(Boolean))].sort()
  const shown = order === 'all' ? data : data.filter((r) => String(r.sales_order ?? r.sales_order_number) === order)
  const columns: DataTableColumn<Row>[] = table.columns.map((c) => ({
    id: c.key,
    header: c.label,
    align: NUMERIC.has(c.kind) ? 'right' : 'left',
    sortValue: (r) => (typeof r[c.key] === 'number' ? (r[c.key] as number) : r[c.key] === null || r[c.key] === undefined ? null : String(r[c.key])),
    searchValue: (r) => String(r[c.key] ?? ''),
    cell: (r) => {
      const text = cellText(r[c.key], c.kind, typeof r.currency === 'string' ? r.currency : null)
      const href = link(c.key, r)
      const est = c.kind === 'est' && typeof r[c.key] === 'number' && (r[c.key] as number) > 0
      const alert = table.alertColumns?.includes(c.key) && typeof r[c.key] === 'number' && (r[c.key] as number) > 0
      return href ? <Link className="text-primary hover:underline" to={href}>{text}</Link>
        : <span className={alert ? 'font-medium text-red-700' : est ? 'text-blue-700 italic' : ''} title={est ? 'Estimate' : undefined}>{text}</span>
    },
  }))
  return (
    <div className="space-y-3" data-testid={`fd-table-${table.id}`}>
      {table.note && <p className="text-xs text-muted-foreground">{table.note}</p>}
      {totals.length > 0 && (
        <div className="flex flex-wrap gap-2" data-testid="fd-table-totals">
          {totals.map((t, i) => (
            <span key={i} className="rounded-md border bg-muted/40 px-2 py-1 text-xs">
              <span className="font-medium">{String(t[table.columns[0].key])}</span>
              {table.columns.slice(1).filter((c) => typeof t[c.key] === 'number').slice(0, 6).map((c) => <span key={c.key} className="ml-2 text-muted-foreground">{c.label}: <span className="text-foreground tabular-nums">{cellText(t[c.key], c.kind, typeof t.currency === 'string' ? t.currency : null)}</span></span>)}
            </span>
          ))}
        </div>
      )}
      <DataTable columns={columns} data={shown} getRowId={(r) => String(r.__i)} searchable searchPlaceholder="Search these records" pageSize={pageSize}
        toolbar={orders.length > 1 ? (
          <Select value={order} onValueChange={setOrder}>
            <SelectTrigger aria-label="Sales order filter" className="w-48"><SelectValue /></SelectTrigger>
            <SelectContent><SelectItem value="all">All sales orders</SelectItem>{orders.map((o) => <SelectItem key={o} value={o}>{o}</SelectItem>)}</SelectContent>
          </Select>
        ) : undefined}
        emptyState={{ icon: Search, title: 'No records', description: 'Nothing to show for this figure.' }} />
    </div>
  )
}

/** Full-width drill-down with the records behind a dashboard figure. */
export function DrilldownDialog({ open, onClose, title, sections, ctx, lines }: {
  open: boolean; onClose: () => void; title: string; sections: SectionId[]; ctx: ExportContext; lines: LinePlan[]
}) {
  const tables = useMemo(() => (open ? buildTables(ctx, sections, lines) : []), [open, ctx, sections, lines])
  const [tab, setTab] = useState(0)
  const [busy, setBusy] = useState<ExportFormat | null>(null)
  const [error, setError] = useState<string | null>(null)
  const current = tables[Math.min(tab, tables.length - 1)]
  const exp = async (format: ExportFormat) => {
    setBusy(format); setError(null)
    try { await exportTables({ ...ctx, generatedAt: new Date() }, tables, lines, format, `fulfilment-${title}`) } catch (e) { setError(describeDataError(e)) } finally { setBusy(null) }
  }
  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent className="grid-cols-[minmax(0,1fr)] sm:max-w-[min(96vw,1400px)]" data-testid="fd-drilldown">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>Records behind this figure, from the existing documents. Estimates are marked in blue italics and are never reservations.</DialogDescription>
        </DialogHeader>
        {tables.length > 1 && (
          <div role="tablist" className="flex flex-wrap gap-2">
            {tables.map((t, i) => <Button key={t.id} size="sm" variant={i === tab ? 'default' : 'outline'} role="tab" aria-selected={i === tab} onClick={() => setTab(i)}>{t.title}</Button>)}
          </div>
        )}
        {current && <TableView table={current} />}
        {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
        <DialogFooter className="gap-2 sm:justify-between">
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" size="sm" disabled={busy !== null} onClick={() => void exp('xlsx')} data-testid="fd-drill-export-xlsx">{busy === 'xlsx' ? <Loader2 className="animate-spin" /> : <FileSpreadsheet />} Export to Excel</Button>
            <Button variant="outline" size="sm" disabled={busy !== null} onClick={() => void exp('csv')}>{busy === 'csv' ? <Loader2 className="animate-spin" /> : <Download />} CSV</Button>
            <Button variant="outline" size="sm" disabled={busy !== null} onClick={() => void exp('pdf')}>{busy === 'pdf' ? <Loader2 className="animate-spin" /> : <FileText />} PDF</Button>
          </div>
          <Button onClick={onClose}>Close</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** Export Dashboard: sections, format and scope. */
export function ExportDialog({ open, onClose, ctx, filteredLineIds, merged }: {
  open: boolean; onClose: () => void; ctx: ExportContext; filteredLineIds: string[]; merged: boolean
}) {
  const [selected, setSelected] = useState<Set<SectionId>>(() => new Set(['summary', 'orders', 'matrix', 'shortages', 'financial', ...(merged ? ['consolidated_products', 'consolidated_bom', 'breakdown'] as SectionId[] : [])]))
  const [format, setFormat] = useState<ExportFormat>('xlsx')
  const [scope, setScope] = useState<ExportScope>('complete')
  const [products, setProducts] = useState<Set<string>>(new Set())
  const [orders, setOrders] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<string | null>(null)
  const productList = [...new Map(ctx.plan.lines.map((l) => [l.line.product_id, l.line])).values()].sort((a, b) => a.sku.localeCompare(b.sku))
  const toggle = <T,>(set: Set<T>, v: T) => { const n = new Set(set); if (n.has(v)) n.delete(v); else n.add(v); return n }
  const lines = scopeLines(ctx.plan, scope, { filteredLineIds, productIds: [...products], orderIds: [...orders] })
  const sections = sectionsForScope(SECTIONS.map((s) => s.id).filter((s) => selected.has(s)), scope)
  const go = async () => {
    setBusy(true); setError(null); setDone(null)
    try {
      const stem = ctx.data.orders.length === 1 ? `${ctx.data.orders[0].sales_order_number}-fulfilment` : `consolidated-fulfilment-${ctx.data.orders.length}-orders`
      const r = await exportFulfilment({ ...ctx, generatedAt: new Date() }, sections, lines, format, stem)
      setDone(`${r.file} downloaded (${r.tables} section${r.tables === 1 ? '' : 's'}).`)
    } catch (e) { setError(describeDataError(e)) } finally { setBusy(false) }
  }
  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent className="grid-cols-[minmax(0,1fr)] sm:max-w-3xl" data-testid="fd-export-dialog">
        <DialogHeader>
          <DialogTitle>Export dashboard</DialogTitle>
          <DialogDescription>Choose what to include. Only data you can see is exported; estimates are labelled as such.</DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div>
            <div className="mb-2 flex items-center justify-between">
              <Label>Sections ({selected.size})</Label>
              <span className="flex gap-2">
                <Button size="sm" variant="outline" onClick={() => setSelected(new Set(SECTIONS.map((s) => s.id)))} data-testid="fd-export-all">Select all</Button>
                <Button size="sm" variant="outline" onClick={() => setSelected(new Set())} data-testid="fd-export-none">Clear all</Button>
              </span>
            </div>
            <div className="grid gap-1.5 sm:grid-cols-2">
              {SECTIONS.map((s) => (
                <label key={s.id} className="flex items-center gap-2 text-sm">
                  <Checkbox checked={selected.has(s.id)} onCheckedChange={() => setSelected((x) => toggle(x, s.id))} aria-label={s.label} data-testid={`fd-sec-${s.id}`} />
                  {s.label}
                </label>
              ))}
            </div>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="fd-format">Format</Label>
              <Select value={format} onValueChange={(v) => setFormat(v as ExportFormat)}>
                <SelectTrigger id="fd-format" data-testid="fd-export-format"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="xlsx">Excel (.xlsx) – one sheet per section</SelectItem>
                  <SelectItem value="pdf">PDF (.pdf) – report</SelectItem>
                  <SelectItem value="csv">CSV (.csv) – a ZIP with one file per section</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="fd-scope">Scope</Label>
              <Select value={scope} onValueChange={(v) => setScope(v as ExportScope)}>
                <SelectTrigger id="fd-scope" data-testid="fd-export-scope"><SelectValue /></SelectTrigger>
                <SelectContent>{(Object.keys(SCOPE_LABELS) as ExportScope[]).filter((k) => merged || !['consolidated', 'individual', 'both', 'orders'].includes(k)).map((k) => <SelectItem key={k} value={k}>{SCOPE_LABELS[k]}</SelectItem>)}</SelectContent>
              </Select>
            </div>
          </div>
          {scope === 'products' && (
            <div className="max-h-40 space-y-1 overflow-y-auto rounded-md border p-2">
              {productList.map((p) => (
                <label key={p.product_id} className="flex items-center gap-2 text-sm">
                  <Checkbox checked={products.has(p.product_id)} onCheckedChange={() => setProducts((x) => toggle(x, p.product_id))} aria-label={p.sku} />{p.sku} — {p.product_name}
                </label>
              ))}
            </div>
          )}
          {scope === 'orders' && (
            <div className="max-h-40 space-y-1 overflow-y-auto rounded-md border p-2">
              {ctx.data.orders.map((o) => (
                <label key={o.id} className="flex items-center gap-2 text-sm">
                  <Checkbox checked={orders.has(o.id)} onCheckedChange={() => setOrders((x) => toggle(x, o.id))} aria-label={o.sales_order_number} />{o.sales_order_number} — {o.customer_name}
                </label>
              ))}
            </div>
          )}
          <p className="text-xs text-muted-foreground" data-testid="fd-export-summary">{sections.length} section(s), {lines.length} order line(s).</p>
          {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
          {done && <p role="status" className="text-sm text-green-800" data-testid="fd-export-done">{done}</p>}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Close</Button>
          <Button disabled={busy || sections.length === 0 || lines.length === 0} onClick={() => void go()} data-testid="fd-export-go">{busy ? <Loader2 className="animate-spin" /> : <Download />} Export</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** Merge Sales Orders / POs: choose orders for a consolidated (planning-only) dashboard. */
export function MergeDialog({ open, onClose, current, warehouses }: {
  open: boolean; onClose: () => void; current: { id: string; sales_order_number: string }[]; warehouses: { id: string; warehouse_code: string }[]
}) {
  const navigate = useNavigate()
  const [term, setTerm] = useState('')
  const search = useDebouncedValue(term, 300)
  const [status, setStatus] = useState<'OPEN' | 'ALL'>('OPEN')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [expiryFrom, setExpiryFrom] = useState('')
  const [expiryTo, setExpiryTo] = useState('')
  const [warehouse, setWarehouse] = useState('all')
  const [fulfilment, setFulfilment] = useState('all')
  const [picked, setPicked] = useState<Map<string, string>>(() => new Map(current.map((c) => [c.id, c.sales_order_number])))
  const list = useAsync(() => (open ? fetchOrdersPage({ search, status: (status === 'ALL' ? null : 'OPEN') as OrderStatusFilter, customerId: null, source: null,
    from: from || null, to: to || null, expiryFrom: expiryFrom || null, expiryTo: expiryTo || null, sort: 'expiry_asc',
    warehouseId: warehouse === 'all' ? null : warehouse, fulfilmentStatus: fulfilment === 'all' ? null : fulfilment }, 0, 50) : Promise.resolve(null)),
  [open, search, status, from, to, expiryFrom, expiryTo, warehouse, fulfilment])
  const toggle = (o: SalesOrderListRow) => setPicked((m) => { const n = new Map(m); if (n.has(o.id)) n.delete(o.id); else n.set(o.id, o.sales_order_number); return n })
  const columns: DataTableColumn<SalesOrderListRow>[] = [
    { id: 'pick', header: '', cell: (o) => <Checkbox checked={picked.has(o.id)} onCheckedChange={() => toggle(o)} aria-label={`Select ${o.sales_order_number}`} /> },
    { id: 'so', header: 'Sales order', cell: (o) => <span className="font-medium">{o.sales_order_number}</span> },
    { id: 'po', header: 'Customer PO', cell: (o) => o.customer_po_number ?? '—' },
    { id: 'customer', header: 'Customer', cell: (o) => o.customer_name_snapshot },
    { id: 'date', header: 'Order date', cell: (o) => formatDate(o.order_date) },
    { id: 'expiry', header: 'SO expiry', cell: (o) => (o.expiry_date ? formatDate(o.expiry_date) : 'None') },
    { id: 'poexpiry', header: 'Customer PO expiry', cell: (o) => (o.customer_po_expiry_date ? formatDate(o.customer_po_expiry_date) : '—') },
    { id: 'wh', header: 'Warehouse', cell: (o) => o.warehouse_code ?? 'Any' },
    { id: 'status', header: 'Status', cell: (o) => o.order_status.replace(/_/g, ' ').toLowerCase() },
    { id: 'ful', header: 'Fulfilment', cell: (o) => ORDER_FULFILMENT_LABELS[o.fulfilment_status] ?? o.fulfilment_status },
  ]
  const go = () => {
    const ids = [...picked.keys()]
    onClose()
    navigate(`/sales/fulfilment?orders=${ids.join(',')}`)
  }
  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent className="grid-cols-[minmax(0,1fr)] sm:max-w-[min(96vw,1200px)]" data-testid="fd-merge-dialog">
        <DialogHeader>
          <DialogTitle>Merge sales orders / POs</DialogTitle>
          <DialogDescription>A combined planning and reporting view only: the orders, POs, reservations and production orders are not changed or merged.</DialogDescription>
        </DialogHeader>
        <div className="flex flex-wrap items-end gap-2">
          <div className="relative w-64"><Search aria-hidden className="absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input aria-label="Search orders to merge" className="pl-9" placeholder="SO no., customer or customer PO" value={term} onChange={(e) => setTerm(e.target.value)} data-testid="fd-merge-search" /></div>
          <Select value={status} onValueChange={(v) => setStatus(v as 'OPEN' | 'ALL')}>
            <SelectTrigger aria-label="Order status" className="w-40"><SelectValue /></SelectTrigger>
            <SelectContent><SelectItem value="OPEN">Open orders</SelectItem><SelectItem value="ALL">All statuses</SelectItem></SelectContent>
          </Select>
          <Select value={fulfilment} onValueChange={setFulfilment}>
            <SelectTrigger aria-label="Fulfilment status" className="w-44"><SelectValue /></SelectTrigger>
            <SelectContent><SelectItem value="all">Any fulfilment</SelectItem>{Object.entries(ORDER_FULFILMENT_LABELS).map(([k, v]) => <SelectItem key={k} value={k}>{v}</SelectItem>)}</SelectContent>
          </Select>
          <Select value={warehouse} onValueChange={setWarehouse}>
            <SelectTrigger aria-label="Warehouse" className="w-36"><SelectValue /></SelectTrigger>
            <SelectContent><SelectItem value="all">Any warehouse</SelectItem>{warehouses.map((w) => <SelectItem key={w.id} value={w.id}>{w.warehouse_code}</SelectItem>)}</SelectContent>
          </Select>
          <label className="text-xs text-muted-foreground">Order date<span className="flex gap-1"><Input type="date" aria-label="Order date from" className="w-36" value={from} onChange={(e) => setFrom(e.target.value)} /><Input type="date" aria-label="Order date to" className="w-36" value={to} onChange={(e) => setTo(e.target.value)} /></span></label>
          <label className="text-xs text-muted-foreground">Expiry date<span className="flex gap-1"><Input type="date" aria-label="Expiry from" className="w-36" value={expiryFrom} onChange={(e) => setExpiryFrom(e.target.value)} /><Input type="date" aria-label="Expiry to" className="w-36" value={expiryTo} onChange={(e) => setExpiryTo(e.target.value)} /></span></label>
        </div>
        <DataTable columns={columns} data={list.data?.rows ?? []} getRowId={(o) => o.id} loading={list.loading} searchable={false} pageSize={10}
          error={list.error ? new Error(describeDataError(list.error)) : null} onRetry={list.reload}
          emptyState={{ icon: Search, title: 'No orders match', description: 'Change the search or filters.' }} />
        <p className="text-sm" data-testid="fd-merge-selected">Selected ({picked.size}): {[...picked.values()].join(', ') || 'none'}</p>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button disabled={picked.size === 0 || picked.size > 100} onClick={go} data-testid="fd-merge-go">Show consolidated dashboard ({picked.size})</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
