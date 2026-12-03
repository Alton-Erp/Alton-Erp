// Sales order fulfilment dashboard (one order on its page, or several merged on /sales/fulfilment). Read-only: data from
// public.sales_order_fulfilment_data, quantities reconciled and planned by fulfilment-model (estimates are labelled).
import {
  AlertTriangle, Ban, CalendarClock, ClipboardList, Download, Factory, GitMerge, IndianRupee, Loader2, Lock, Package, PackageCheck,
  RefreshCw, Truck, Wrench,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'

import { usePermissions } from '@/auth/use-permissions'
import { ErrorState } from '@/components/common/error-state'
import { StatusBadge } from '@/components/common/status-badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { DrilldownDialog, ExportDialog, MergeDialog, TableView } from '@/features/sales/fulfilment/fulfilment-dialogs'
import { buildTables, type ExportContext, type SectionId } from '@/features/sales/fulfilment/fulfilment-export'
import { FulfilmentMatrix } from '@/features/sales/fulfilment/fulfilment-matrix'
import {
  PRIORITY_LABELS, SHORTAGE_CLASS_LABELS, daysLeft, formatUnitTotals, kpis, planFulfilment,
  type FulfilmentData, type LinePlan, type PlanningPriority, type UnitTotals,
} from '@/features/sales/fulfilment/fulfilment-model'
import { useAsync } from '@/hooks/use-async'
import { describeDataError } from '@/lib/errors'
import { formatDate, formatDateTime } from '@/lib/format'
import { cn } from '@/lib/utils'
import { FULFILMENT_DATA_CHANGED } from '@/features/sales/fulfilment/fulfilment-events'
import { fetchFulfilmentData } from '@/services/sales'

const qty = (n: number) => new Intl.NumberFormat('en-IN', { maximumFractionDigits: 3 }).format(n)
const moneyText = (t: Record<string, number>) => {
  const e = Object.entries(t)
  return e.length ? e.map(([c, v]) => new Intl.NumberFormat('en-IN', { style: 'currency', currency: c || 'INR', maximumFractionDigits: 2 }).format(v)).join(' · ') : '—'
}
const units = (t: UnitTotals) => formatUnitTotals(t, qty)

/** Reconciliation parts (mutually exclusive) and their drill-downs. */
const SEGMENTS: { key: keyof Pick<LinePlan, 'fulfilled' | 'cancelled' | 'reserved' | 'allocated_production' | 'unreserved_stock' | 'unallocated_production' | 'manufacturable' | 'shortage' | 'not_assessed'>;
  label: string; color: string; estimate: boolean; sections: SectionId[] }[] = [
  { key: 'fulfilled', label: 'Fulfilled (dispatched)', color: '#16A34A', estimate: false, sections: ['dispatches'] },
  { key: 'cancelled', label: 'Cancelled', color: '#9CA3AF', estimate: false, sections: ['cancelled'] },
  { key: 'reserved', label: 'Reserved finished goods', color: '#2563EB', estimate: false, sections: ['reserved', 'ready'] },
  { key: 'allocated_production', label: 'In production (linked)', color: '#7C3AED', estimate: false, sections: ['production'] },
  { key: 'unreserved_stock', label: 'Free stock (estimate)', color: '#0EA5E9', estimate: true, sections: ['fg_availability'] },
  { key: 'unallocated_production', label: 'Unlinked production (estimate)', color: '#A78BFA', estimate: true, sections: ['production'] },
  { key: 'manufacturable', label: 'Can be made now (estimate)', color: '#F59E0B', estimate: true, sections: ['manufacturing', 'bom_components'] },
  { key: 'shortage', label: 'Shortage', color: '#DC2626', estimate: true, sections: ['shortages', 'purchase'] },
  { key: 'not_assessed', label: 'Not assessed (no access)', color: '#CBD5E1', estimate: false, sections: ['outstanding'] },
]
const hatch = (color: string) => `repeating-linear-gradient(135deg, ${color} 0 6px, color-mix(in srgb, ${color} 55%, white) 6px 9px)`

function StackedBar({ lines, unit, onSelect }: { lines: LinePlan[]; unit: string; onSelect: (s: (typeof SEGMENTS)[number]) => void }) {
  const totals = SEGMENTS.map((s) => ({ s, v: lines.reduce((a, l) => a + Number(l[s.key]), 0) }))
  const total = totals.reduce((a, t) => a + t.v, 0)
  if (total <= 0) return null
  return (
    <div className="space-y-1.5" data-testid={`fd-recon-${unit}`}>
      <div className="flex items-baseline justify-between text-xs text-muted-foreground"><span>{unit}</span><span className="tabular-nums">{qty(total)} {unit} ordered</span></div>
      <div className="flex h-6 w-full overflow-hidden rounded-md border" role="group" aria-label={`Ordered quantity in ${unit}, by status`}>
        {totals.filter((t) => t.v > 0).map(({ s, v }) => (
          <button key={s.key} type="button" title={`${s.label}: ${qty(v)} ${unit}`} aria-label={`${s.label}: ${qty(v)} ${unit}`} onClick={() => onSelect(s)}
            className="h-full transition-opacity hover:opacity-80 focus-visible:outline-2 focus-visible:outline-offset-[-2px]" data-segment={s.key}
            style={{ width: `${(v / total) * 100}%`, background: s.estimate && s.key !== 'shortage' ? hatch(s.color) : s.color, minWidth: 3 }} />
        ))}
      </div>
    </div>
  )
}

function Legend({ onSelect }: { onSelect: (s: (typeof SEGMENTS)[number]) => void }) {
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
      {SEGMENTS.map((s) => (
        <button key={s.key} type="button" className="inline-flex items-center gap-1.5 hover:underline" onClick={() => onSelect(s)}>
          <span aria-hidden className="inline-block size-3 rounded-sm border" style={{ background: s.estimate && s.key !== 'shortage' ? hatch(s.color) : s.color }} />{s.label}
        </button>
      ))}
    </div>
  )
}

function Kpi({ label, value, hint, icon: Icon, tone = 'neutral', onClick, testId, basis }: {
  label: string; value: string; hint?: string; icon: typeof Package; tone?: 'neutral' | 'good' | 'info' | 'warn' | 'bad' | 'prod'
  onClick: () => void; testId: string; basis: 'Confirmed' | 'Estimate' | 'Mixed'
}) {
  const toneCls = { neutral: 'bg-gray-100 text-gray-700', good: 'bg-green-50 text-green-700', info: 'bg-blue-50 text-blue-700', warn: 'bg-amber-50 text-amber-700', bad: 'bg-red-50 text-red-700', prod: 'bg-violet-50 text-violet-700' }[tone]
  return (
    <button type="button" onClick={onClick} data-testid={testId}
      className="flex flex-col gap-2 rounded-xl border bg-card p-4 text-left shadow-sm transition hover:border-primary/50 hover:shadow focus-visible:ring-[3px] focus-visible:ring-ring/40 focus-visible:outline-none">
      <span className="flex items-start justify-between gap-2">
        <span className="text-sm font-medium text-muted-foreground">{label}</span>
        <span className={cn('flex size-8 shrink-0 items-center justify-center rounded-lg', toneCls)}><Icon aria-hidden className="size-4" /></span>
      </span>
      <span className="text-lg leading-tight font-semibold tabular-nums">{value}</span>
      <span className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>{hint}</span>
        <span className={cn('rounded px-1.5 py-0.5', basis === 'Estimate' ? 'bg-blue-50 text-blue-700 italic' : basis === 'Mixed' ? 'bg-amber-50 text-amber-800' : 'bg-green-50 text-green-800')}>{basis}</span>
      </span>
    </button>
  )
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return <div><dt className="text-xs text-muted-foreground">{label}</dt><dd className="text-sm font-medium">{children}</dd></div>
}

function poExpiryText(date: string, today: string): string {
  const d = daysLeft(date, today)!
  return d < 0 ? `expired ${-d} day(s) ago` : d === 0 ? 'expires today' : `${d} day(s) left`
}

function expiryInfo(expiry: string | null, today: string, autoCancelled: boolean, review: string | null, closed: boolean): { text: string; tone: 'success' | 'warning' | 'danger' | 'neutral' | 'info' } {
  if (autoCancelled) return { text: 'Auto cancelled', tone: 'info' }
  if (!expiry) return { text: 'No expiry', tone: 'neutral' }
  if (closed) return { text: 'Closed', tone: 'neutral' }
  if (review) return { text: 'Expired – requires review', tone: 'danger' }
  const d = daysLeft(expiry, today)!
  if (d < 0) return { text: `Expired ${-d} day(s) ago`, tone: 'danger' }
  if (d === 0) return { text: 'Expires today', tone: 'warning' }
  if (d <= 7) return { text: `${d} day(s) left`, tone: 'warning' }
  return { text: `${d} days left`, tone: 'success' }
}

export interface DashboardProps {
  orderIds: string[]
  merged: boolean
  /** Planning priority (merged view keeps it in the address). */
  priority?: PlanningPriority
  onPriorityChange?: (p: PlanningPriority) => void
  manualOrder?: string[]
  onManualOrderChange?: (ids: string[]) => void
  /** Changes when the page around the dashboard changed the order (reload). */
  refreshKey?: number
}

export function FulfilmentDashboard({ orderIds, merged, priority: priorityProp, onPriorityChange, manualOrder, onManualOrderChange, refreshKey = 0 }: DashboardProps) {
  const { has } = usePermissions()
  const [refresh, setRefresh] = useState(0)
  const key = orderIds.join(',')
  const data = useAsync(() => fetchFulfilmentData(orderIds), [key, refresh, refreshKey])
  // Reload when the user comes back to the window, or when another screen of this app reports a change (dispatch,
  // cancellation, reservation, production, receipt), at most once a minute. No polling.
  const lastLoad = useRef(0)
  useEffect(() => { if (data.data) lastLoad.current = Date.now() }, [data.data])
  useEffect(() => {
    const maybe = () => { if (document.visibilityState === 'visible' && Date.now() - lastLoad.current > 60_000) setRefresh((n) => n + 1) }
    const changed = () => setRefresh((n) => n + 1)
    window.addEventListener('focus', maybe)
    document.addEventListener('visibilitychange', maybe)
    window.addEventListener(FULFILMENT_DATA_CHANGED, changed)
    return () => { window.removeEventListener('focus', maybe); document.removeEventListener('visibilitychange', maybe); window.removeEventListener(FULFILMENT_DATA_CHANGED, changed) }
  }, [])
  const [localPriority, setLocalPriority] = useState<PlanningPriority>('EXPIRY')
  const priority = priorityProp ?? localPriority
  const setPriority = onPriorityChange ?? setLocalPriority
  const [drill, setDrill] = useState<{ title: string; sections: SectionId[]; lines?: LinePlan[] } | null>(null)
  const [exporting, setExporting] = useState(false)
  const [merging, setMerging] = useState(false)
  const [filteredIds, setFilteredIds] = useState<string[] | null>(null)
  const [view, setView] = useState<'products' | 'orders' | 'sequence' | 'bom'>('products')
  const d = data.data as FulfilmentData | null
  const plan = useMemo(() => (d ? planFulfilment(d, { priority, manualOrder }) : null), [d, priority, manualOrder])
  const ctx: ExportContext | null = useMemo(() => (d && plan ? { data: d, plan, generatedAt: new Date(d.as_of), filters: [`Planning priority: ${PRIORITY_LABELS[priority]}`] } : null), [d, plan, priority])

  if (data.loading && !d) return <Card className="mb-6"><CardContent className="flex items-center gap-2 p-6 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" /> Loading the fulfilment dashboard…</CardContent></Card>
  if (data.error || !d || !plan || !ctx) return <Card className="mb-6"><ErrorState message={describeDataError(data.error)} onRetry={data.reload} /></Card>

  const k = kpis(plan)
  // Unreserved demand of open orders outside the selection, once per product and unit (only where estimates use free supply).
  const competing: UnitTotals = {}
  const seen = new Set<string>()
  for (const l of plan.lines) {
    const id = `${l.line.product_id}|${l.line.unit}`
    if (!l.competing || seen.has(id) || (l.unreserved_stock <= 0 && l.unallocated_production <= 0)) continue
    seen.add(id)
    competing[l.line.unit] = (competing[l.line.unit] ?? 0) + l.competing.unreserved
  }
  const lines = plan.lines
  const unitGroups = [...new Set(lines.map((l) => l.line.unit))].sort()
  const open = (title: string, sections: SectionId[], ls?: LinePlan[]) => setDrill({ title, sections, lines: ls })
  const o = d.orders[0]
  const closed = (x: typeof o) => x.order_status === 'CANCELLED' || x.order_status === 'FULFILLED'
  const exp = expiryInfo(o.expiry_date, d.today, o.cancellation_source === 'AUTO_EXPIRY', o.expiry_review_reason, closed(o))
  const restrictedText: Record<string, string> = { stock: 'stock', production: 'production orders', boms: 'BOMs', incoming: 'purchase orders', invoices: 'invoices' }
  const shortClasses = Object.entries(lines.reduce<Record<string, Record<string, number>>>((acc, l) => {
    if (l.shortage > 0 && l.shortage_class) { acc[l.shortage_class] ??= {}; acc[l.shortage_class][l.line.unit] = (acc[l.shortage_class][l.line.unit] ?? 0) + l.shortage }
    return acc
  }, {}))
  const products = [...new Map(lines.map((l) => [`${l.line.product_id}|${l.line.unit}`, l])).keys()]
  const productProgress = products.map((pk) => {
    const ls = lines.filter((l) => `${l.line.product_id}|${l.line.unit}` === pk)
    const eff = ls.reduce((s, l) => s + l.ordered - l.cancelled, 0)
    const ful = ls.reduce((s, l) => s + Math.min(l.fulfilled, l.ordered - l.cancelled), 0)
    return { key: pk, sku: ls[0].line.sku, name: ls[0].line.product_name, unit: ls[0].line.unit, eff, pct: eff > 0 ? (ful / eff) * 100 : 100, lines: ls }
  }).sort((a, b) => a.pct - b.pct)

  return (
    <div className="mb-6 space-y-4" data-testid="fd-dashboard">
      <Card>
        <CardContent className="space-y-4 p-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="text-base font-semibold">{merged ? `Consolidated fulfilment: ${d.orders.length} sales orders` : 'Fulfilment dashboard'}</h2>
              <p className="text-xs text-muted-foreground" data-testid="fd-refreshed">Data as of {formatDateTime(d.as_of)} · read-only; estimates never reserve or allocate anything</p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Select value={priority} onValueChange={(v) => setPriority(v as PlanningPriority)}>
                <SelectTrigger aria-label="Planning priority" className="w-64" data-testid="fd-priority"><SelectValue /></SelectTrigger>
                <SelectContent>{(Object.keys(PRIORITY_LABELS) as PlanningPriority[]).filter((p) => merged || p !== 'MANUAL').map((p) => <SelectItem key={p} value={p}>{PRIORITY_LABELS[p]}</SelectItem>)}</SelectContent>
              </Select>
              <Button variant="outline" onClick={() => setRefresh((n) => n + 1)} disabled={data.loading} data-testid="fd-refresh">{data.loading ? <Loader2 className="animate-spin" /> : <RefreshCw />} Refresh dashboard</Button>
              <Button variant="outline" onClick={() => setMerging(true)} data-testid="fd-merge"><GitMerge /> Merge Sales Orders / POs</Button>
              <Button onClick={() => setExporting(true)} data-testid="fd-export"><Download /> Export dashboard</Button>
            </div>
          </div>
          {plan.restricted.length > 0 && (
            <p className="flex items-start gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm text-slate-700" data-testid="fd-restricted">
              <Lock className="mt-0.5 size-4 shrink-0" />Not shown (no permission): {plan.restricted.map((r) => restrictedText[r]).join(', ')}. Figures that depend on them are marked "not assessed", never zero.
            </p>
          )}
          {!merged ? (
            <dl className="grid gap-3 sm:grid-cols-3 xl:grid-cols-6" data-testid="fd-header">
              <Field label="Sales order">{o.sales_order_number}</Field>
              <Field label="Customer">{o.customer_name}</Field>
              <Field label="Customer PO">{o.customer_po_number ?? '—'}</Field>
              <Field label="Order date">{formatDate(o.order_date)}</Field>
              <Field label="Customer PO date">{o.customer_po_date ? formatDate(o.customer_po_date) : '—'}</Field>
              <Field label="Expected delivery">{o.requested_delivery_date ? formatDate(o.requested_delivery_date) : '—'}</Field>
              <Field label="Sales order expiry">{o.expiry_date ? formatDate(o.expiry_date) : 'No expiry'}</Field>
              <Field label="Customer PO expiry">{o.customer_po_expiry_date ? <span>{formatDate(o.customer_po_expiry_date)} <span className="text-xs text-muted-foreground">({poExpiryText(o.customer_po_expiry_date, d.today)}, information only)</span></span> : <span className="text-muted-foreground">Not set</span>}</Field>
              <Field label="Expiry"><StatusBadge label={exp.text} tone={exp.tone} /></Field>
              <Field label="Order status">{o.status.replace(/_/g, ' ').toLowerCase()}</Field>
              <Field label="Fulfilment">{k.fulfilment_pct === null ? '—' : `${k.fulfilment_pct}%`}</Field>
              <Field label="Warehouse">{o.warehouse_code ? `${o.warehouse_code} — ${o.warehouse_name}` : 'Any warehouse'}</Field>
              <Field label="Owner">{o.owner_name ?? '—'}</Field>
              <Field label="Last updated">{formatDateTime(o.updated_at)}</Field>
            </dl>
          ) : (
            <div className="overflow-x-auto" data-testid="fd-orders">
              <table className="w-full text-sm">
                <thead className="text-xs text-muted-foreground"><tr><th className="pb-1 text-left">#</th><th className="pb-1 text-left">Sales order</th><th className="pb-1 text-left">Customer PO</th><th className="pb-1 text-left">Customer</th><th className="pb-1 text-left">Order date</th><th className="pb-1 text-left">Expiry</th><th className="pb-1 text-left">Customer PO expiry</th><th className="pb-1 text-left">Status</th><th className="pb-1 text-right">Fulfilled</th>{priority === 'MANUAL' && <th className="pb-1 text-right">Priority</th>}</tr></thead>
                <tbody>
                  {[...d.orders].sort((a, b) => Math.min(...lines.filter((l) => l.order.id === a.id).map((l) => l.sequence)) - Math.min(...lines.filter((l) => l.order.id === b.id).map((l) => l.sequence))).map((x, i, arr) => {
                    const e = expiryInfo(x.expiry_date, d.today, x.cancellation_source === 'AUTO_EXPIRY', x.expiry_review_reason, closed(x))
                    const ls = lines.filter((l) => l.order.id === x.id)
                    const eff = ls.reduce((s, l) => s + l.ordered - l.cancelled, 0)
                    const ids = arr.map((y) => y.id)
                    const move = (dir: -1 | 1) => { const n = [...ids]; const j = i + dir; if (j < 0 || j >= n.length) return; [n[i], n[j]] = [n[j], n[i]]; onManualOrderChange?.(n) }
                    return (
                      <tr key={x.id} className="border-t">
                        <td className="py-1.5 tabular-nums">{i + 1}</td>
                        <td className="py-1.5">{has('sales_orders.read') ? <Link className="font-medium text-primary hover:underline" to={`/sales/orders/${x.id}`}>{x.sales_order_number}</Link> : x.sales_order_number}</td>
                        <td className="py-1.5">{x.customer_po_number ?? '—'}</td><td className="py-1.5">{x.customer_name}</td><td className="py-1.5">{formatDate(x.order_date)}</td>
                        <td className="py-1.5">{x.expiry_date ? formatDate(x.expiry_date) : '—'} <StatusBadge label={e.text} tone={e.tone} /></td>
                        <td className="py-1.5">{x.customer_po_expiry_date ? `${formatDate(x.customer_po_expiry_date)} (${poExpiryText(x.customer_po_expiry_date, d.today)})` : '—'}</td>
                        <td className="py-1.5">{x.status.replace(/_/g, ' ').toLowerCase()}</td>
                        <td className="py-1.5 text-right tabular-nums">{eff > 0 ? `${Math.round((ls.reduce((s, l) => s + Math.min(l.fulfilled, l.ordered - l.cancelled), 0) / eff) * 1000) / 10}%` : '—'}</td>
                        {priority === 'MANUAL' && <td className="py-1.5 text-right"><Button size="sm" variant="ghost" aria-label={`Move ${x.sales_order_number} up`} disabled={i === 0} onClick={() => move(-1)}>↑</Button><Button size="sm" variant="ghost" aria-label={`Move ${x.sales_order_number} down`} disabled={i === arr.length - 1} onClick={() => move(1)}>↓</Button></td>}
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4" data-testid="fd-kpis">
        <Kpi testId="fd-kpi-ordered" label="Total ordered" value={units(k.ordered)} hint={`${lines.length} line(s)`} icon={ClipboardList} basis="Confirmed" onClick={() => open('Total ordered quantity', ['ordered'])} />
        <Kpi testId="fd-kpi-reserved" label="Reserved quantity" value={units(k.reserved)} hint={merged ? "These orders' reservations only" : "This order's reservations only"} icon={Lock} tone="info" basis="Confirmed" onClick={() => open('Reserved quantity', ['reserved'])} />
        <Kpi testId="fd-kpi-ready" label="Ready to dispatch" value={units(k.ready)} hint="Overlaps reserved; not added" icon={PackageCheck} tone="info" basis="Confirmed" onClick={() => open('Ready to dispatch', ['ready'])} />
        <Kpi testId="fd-kpi-production" label="Currently in production" value={units(k.in_production)} hint={Object.keys(k.unlinked_production).length ? `+ ${units(k.unlinked_production)} unlinked (est.)` : 'Linked production orders'} icon={Factory} tone="prod" basis={Object.keys(k.unlinked_production).length ? 'Mixed' : 'Confirmed'} onClick={() => open('Currently in production', ['production'])} />
        <Kpi testId="fd-kpi-manufacturable" label="To be produced – materials available" value={units(k.manufacturable)} hint="From components in stock" icon={Wrench} tone="warn" basis="Estimate" onClick={() => open('To be produced – materials available', ['manufacturing', 'bom_components'])} />
        <Kpi testId="fd-kpi-shortage" label="Out of stock / material shortage" value={units(k.shortage)} hint={Object.keys(k.not_assessed).length ? `${units(k.not_assessed)} not assessed` : 'After stock, production and materials'} icon={AlertTriangle} tone="bad" basis="Estimate" onClick={() => open('Out of stock / material shortage', ['shortages', 'purchase', 'incoming'])} />
        <Kpi testId="fd-kpi-fulfilled" label="Fulfilled / dispatched" value={units(k.fulfilled)} hint={k.fulfilment_pct === null ? 'Mixed units / currencies: see per product' : `${k.fulfilment_pct}% fulfilled`} icon={Truck} tone="good" basis="Confirmed" onClick={() => open('Fulfilled / dispatched', ['dispatches'])} />
        <Kpi testId="fd-kpi-outstanding" label="Outstanding" value={units(k.outstanding)} hint="Ordered − cancelled − dispatched" icon={Package} basis="Confirmed" onClick={() => open('Outstanding quantity', ['outstanding'])} />
        <Kpi testId="fd-kpi-cancelled" label="Cancelled" value={units(k.cancelled)} hint="Manual and automatic expiry" icon={Ban} basis="Confirmed" onClick={() => open('Cancelled quantity', ['cancelled'])} />
        <Kpi testId="fd-kpi-expiry" label="Expiry date" value={merged ? `${d.orders.filter((x) => x.expiry_date).length} of ${d.orders.length} with expiry` : (o.expiry_date ? formatDate(o.expiry_date) : 'No expiry')} hint={merged ? `Earliest: ${(() => { const e = d.orders.map((x) => x.expiry_date).filter((x): x is string => !!x).sort()[0]; return e ? formatDate(e) : '—' })()}` : exp.text} icon={CalendarClock} tone={exp.tone === 'danger' ? 'bad' : exp.tone === 'warning' ? 'warn' : 'neutral'} basis="Confirmed" onClick={() => open('Expiry date', ['expiry'])} />
        <Kpi testId="fd-kpi-value" label="Value excl. GST" value={moneyText(k.values.net)} hint={`After cancellations · original ${moneyText(k.values.original)}`} icon={IndianRupee} tone="good" basis="Confirmed" onClick={() => open('Financial value excluding GST', ['financial'])} />
      </div>

      {(Object.keys(k.free_stock).length > 0 || Object.keys(k.unlinked_production).length > 0 || Object.keys(k.manufacturable).length > 0) && (
        <p className="rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-xs text-blue-900" data-testid="fd-planning-note">
          Free stock, unlinked production and "can be made now" are planning estimates for the selected order(s) only: nothing is reserved.
          {Object.keys(competing).length
            ? ` Other open orders outside this selection have ${units(competing)} of unreserved demand for the same products and may compete for the same stock (see the product rows).`
            : ' No other open order has unreserved demand for these products.'}
        </p>
      )}

      <div className="grid gap-4 xl:grid-cols-3">
        <Card className="xl:col-span-2">
          <CardHeader><div><CardTitle>Where the ordered quantity stands</CardTitle>
            <CardDescription>Each part counted once (dispatched, cancelled, reserved, in production, free stock, can be made, short). Hatched = estimate. Click a part for its records.</CardDescription></div></CardHeader>
          <CardContent className="space-y-3">
            {unitGroups.map((u) => <StackedBar key={u} unit={u} lines={lines.filter((l) => l.line.unit === u)} onSelect={(s) => open(s.label, s.sections, lines.filter((l) => l.line.unit === u && Number(l[s.key]) > 0))} />)}
            <Legend onSelect={(s) => open(s.label, s.sections, lines.filter((l) => Number(l[s.key]) > 0))} />
          </CardContent>
        </Card>
        <Card>
          <CardHeader><div><CardTitle>Financial progress (excl. GST)</CardTitle><CardDescription>Original = fulfilled + cancelled + outstanding, per currency</CardDescription></div></CardHeader>
          <CardContent className="space-y-4 text-sm" data-testid="fd-financial">
            {Object.keys(k.values.original).sort().map((cur) => {
              const orig = k.values.original[cur] ?? 0
              const one = (v: number) => moneyText({ [cur]: v })
              const bars = [
                { label: 'Fulfilled', v: k.values.fulfilled[cur] ?? 0, color: '#16A34A' },
                { label: 'Cancelled', v: k.values.cancelled[cur] ?? 0, color: '#9CA3AF' },
                { label: 'Outstanding', v: k.values.outstanding[cur] ?? 0, color: '#F59E0B' },
                ...(d.invoices ? [{ label: 'Invoiced (posted, separate)', v: k.values.invoiced[cur] ?? 0, color: '#2563EB' }] : []),
              ]
              return (
                <div key={cur} className="space-y-1.5" data-testid={`fd-financial-${cur}`}>
                  <p className="flex justify-between text-xs font-medium"><span>Original value ({cur})</span><span className="tabular-nums">{one(orig)}</span></p>
                  {bars.map((x) => (
                    <button key={x.label} type="button" className="block w-full text-left" onClick={() => open('Financial value excluding GST', ['financial'])}>
                      <span className="flex justify-between text-xs"><span>{x.label}</span><span className="tabular-nums">{one(x.v)}</span></span>
                      <span className="mt-1 block h-2 rounded bg-muted"><span className="block h-2 rounded" style={{ width: `${orig > 0 ? Math.min(100, (x.v / orig) * 100) : 0}%`, background: x.color }} /></span>
                    </button>
                  ))}
                  <p className="text-xs text-muted-foreground">Net after cancellations {one(k.values.net[cur] ?? 0)} · GST {one(k.values.gst[cur] ?? 0)} · incl. GST {one(k.values.total_incl_gst[cur] ?? 0)}</p>
                </div>
              )
            })}
          </CardContent>
        </Card>
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <Card>
          <CardHeader><div><CardTitle>Production coverage</CardTitle><CardDescription>Outstanding quantity covered by production</CardDescription></div></CardHeader>
          <CardContent className="space-y-1 text-sm" data-testid="fd-production">
            {[['In production (linked, confirmed)', k.in_production, 'production'], ['Unlinked production (estimate)', k.unlinked_production, 'production'], ['Can be made now (estimate)', k.manufacturable, 'manufacturing']].map(([label, t, sec]) => (
              <button key={label as string} type="button" className="flex w-full justify-between rounded px-1 py-0.5 text-left hover:bg-muted" onClick={() => open(label as string, [sec as SectionId])}>
                <span>{label as string}</span><span className="tabular-nums">{units(t as UnitTotals)}</span>
              </button>
            ))}
            {!d.production && <p className="text-xs text-muted-foreground">Production orders are not visible to you.</p>}
          </CardContent>
        </Card>
        <Card>
          <CardHeader><div><CardTitle>Shortage breakdown</CardTitle><CardDescription>By how it can be resolved</CardDescription></div></CardHeader>
          <CardContent className="space-y-1 text-sm" data-testid="fd-shortage-breakdown">
            {shortClasses.length === 0 ? <p className="text-muted-foreground">{Object.keys(k.not_assessed).length ? 'Not assessed (no access to stock or BOMs).' : 'No shortage.'}</p> : shortClasses.map(([cls, t]) => (
              <button key={cls} type="button" className="flex w-full justify-between rounded px-1 py-0.5 text-left hover:bg-muted" onClick={() => open(SHORTAGE_CLASS_LABELS[cls as keyof typeof SHORTAGE_CLASS_LABELS], ['shortages', 'purchase'], lines.filter((l) => l.shortage_class === cls))}>
                <span>{SHORTAGE_CLASS_LABELS[cls as keyof typeof SHORTAGE_CLASS_LABELS]}</span><span className="tabular-nums text-red-700">{units(t)}</span>
              </button>
            ))}
          </CardContent>
        </Card>
        <Card>
          <CardHeader><div><CardTitle>Expiry countdown</CardTitle><CardDescription>India time; cancelled automatically after the date</CardDescription></div></CardHeader>
          <CardContent className="space-y-1 text-sm" data-testid="fd-expiry">
            {d.orders.map((x) => {
              const e = expiryInfo(x.expiry_date, d.today, x.cancellation_source === 'AUTO_EXPIRY', x.expiry_review_reason, closed(x))
              return (
                <button key={x.id} type="button" className="flex w-full items-center justify-between gap-2 rounded px-1 py-0.5 text-left hover:bg-muted" onClick={() => open('Expiry date', ['expiry'])}>
                  <span>{x.sales_order_number}{x.expiry_date ? ` · ${formatDate(x.expiry_date)}` : ''}</span><StatusBadge label={e.text} tone={e.tone} />
                </button>
              )
            })}
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader><div><CardTitle>Product-wise fulfilment progress</CardTitle><CardDescription>Least fulfilled first; click a product for its full breakdown.</CardDescription></div></CardHeader>
        <CardContent className="max-h-72 space-y-1.5 overflow-y-auto" data-testid="fd-product-progress">
          {productProgress.map((p) => (
            <button key={p.key} type="button" className="grid w-full grid-cols-[minmax(0,14rem)_1fr_4rem] items-center gap-3 text-left text-xs hover:bg-muted/50"
              onClick={() => open(`${p.sku} — ${p.name}`, ['matrix', 'reserved', 'production', 'bom_components', 'shortages', 'dispatches'], p.lines)}>
              <span className="truncate" title={`${p.sku} — ${p.name}`}>{p.sku} · {qty(p.eff)} {p.unit}</span>
              <span className="h-2 rounded bg-muted"><span className="block h-2 rounded bg-green-600" style={{ width: `${Math.min(100, p.pct)}%` }} /></span>
              <span className="text-right tabular-nums">{Math.round(p.pct * 10) / 10}%</span>
            </button>
          ))}
        </CardContent>
      </Card>

      {merged && (
        <div role="tablist" className="flex flex-wrap gap-2" data-testid="fd-views">
          {([['products', 'Consolidated product view'], ['orders', 'Individual sales order / PO view'], ['sequence', 'Planning allocation sequence'], ['bom', 'Consolidated BOM and procurement']] as const).map(([v, label]) => (
            <Button key={v} size="sm" variant={view === v ? 'default' : 'outline'} role="tab" aria-selected={view === v} onClick={() => setView(v)}>{label}</Button>
          ))}
        </div>
      )}
      {(!merged || view === 'products' || view === 'orders') && (
        <FulfilmentMatrix key={merged && view === 'products' ? 'products' : 'lines'} plan={plan} data={d} consolidated={merged && view === 'products'} onFilteredChange={setFilteredIds}
          onOpen={(title, ls) => open(title, ['matrix', 'reserved', 'production', 'bom_components', 'shortages', 'dispatches'], ls)} />
      )}
      {merged && view === 'sequence' && (
        <Card>
          <CardHeader><div><CardTitle>Planning allocation sequence</CardTitle>
            <CardDescription>{PRIORITY_LABELS[priority]}. Confirmed reservations and linked production stay with their orders; free stock, unlinked production and components are then given to lines in this order (simulation only).</CardDescription></div></CardHeader>
          <CardContent data-testid="fd-sequence">
            <TableView table={{ id: 'outstanding', title: 'Allocation sequence', sheet: 'Sequence', flags: plan.sequence.map((s) => (s.kind === 'SHORTAGE' ? 'shortage' : s.confirmed ? null : 'estimate')),
              columns: [{ key: 'sequence', label: '#', kind: 'int' }, { key: 'sales_order', label: 'Sales order', kind: 'code' }, { key: 'line_no', label: 'Line', kind: 'int' },
                { key: 'sku', label: 'SKU', kind: 'code' }, { key: 'kind', label: 'Covered by', kind: 'text' }, { key: 'quantity', label: 'Quantity', kind: 'qty' }, { key: 'unit', label: 'UOM', kind: 'code' },
                { key: 'basis', label: 'Basis', kind: 'text' }, { key: 'detail', label: 'Detail', kind: 'text' }],
              rows: plan.sequence.map((s) => ({ sequence: s.sequence, sales_order: s.sales_order_number, _so_id: lines.find((l) => l.order.sales_order_number === s.sales_order_number)?.order.id ?? null,
                line_no: s.line_no, sku: s.sku, kind: s.kind.replace(/_/g, ' ').toLowerCase(), quantity: s.quantity, unit: s.unit, basis: s.confirmed ? 'Confirmed' : 'Estimate', detail: s.detail })) }} pageSize={50} />
          </CardContent>
        </Card>
      )}
      {merged && view === 'bom' && (
        <Card>
          <CardHeader><div><CardTitle>Consolidated BOM and procurement requirements</CardTitle><CardDescription>Every component netted once across all selected orders and products (multi-level). Estimate.</CardDescription></div></CardHeader>
          <CardContent data-testid="fd-consolidated-bom">{buildTables(ctx, ['consolidated_bom'], lines).map((t) => <TableView key={t.id} table={t} pageSize={50} />)}</CardContent>
        </Card>
      )}

      {drill && <DrilldownDialog open title={drill.title} sections={drill.sections} ctx={ctx} lines={drill.lines ?? lines} onClose={() => setDrill(null)} />}
      {exporting && <ExportDialog open ctx={ctx} merged={merged} filteredLineIds={filteredIds ?? lines.map((l) => l.line.id)} onClose={() => setExporting(false)} />}
      {merging && <MergeDialog open current={d.orders.map((x) => ({ id: x.id, sales_order_number: x.sales_order_number }))} warehouses={d.warehouses} onClose={() => setMerging(false)} />}
    </div>
  )
}
