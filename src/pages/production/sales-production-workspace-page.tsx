import { useState } from 'react'
import { ClipboardList } from 'lucide-react'
import { Link, useSearchParams } from 'react-router-dom'
import { DataTable, type DataTableColumn } from '@/components/common/data-table'
import { PageHeader } from '@/components/common/page-header'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { usePermissions } from '@/auth/use-permissions'
import { useAsync } from '@/hooks/use-async'
import { describeDataError } from '@/lib/errors'
import { formatDate, formatDateTime } from '@/lib/format'
import { shopPdf, shopWorkbook, type ReportMode } from '@/features/production/production-report-model'
import { ProductionBatch } from '@/features/production/production-batch'
import { CancellationReviewQueue } from '@/features/production/cancellation-review-queue'
import { formatQty } from '@/features/inventory/inventory-model'
import { canvasRasterizer, loadPdfFonts } from '@/features/sales/fulfilment/fulfilment-export'
import { planFulfilment, type LinePlan } from '@/features/sales/fulfilment/fulfilment-model'
import { fetchOrdersPage, type OrderStatusFilter } from '@/services/sales'
import { fetchProductionFulfilment, planningRpc, BASIS, CATEGORIES, type ConsolidatedPlan, type ConsolidatedResult, type ProductionCategory, type ProductionDemand, type ProductionSnapshot, type QuantityBasis, type ReportState } from '@/services/multi-po'
import type { SalesOrderListRow } from '@/types/database-sales'

const orderColumns: DataTableColumn<SalesOrderListRow>[] = [
  { id: 'order', header: 'Sales order', cell: (r) => <Link className="underline" to={`/sales/orders/${r.id}`}>{r.sales_order_number}</Link> },
  { id: 'customer', header: 'Customer', cell: (r) => r.customer_name_snapshot },
  { id: 'po', header: 'Customer PO', cell: (r) => r.customer_po_number ?? '—' },
  { id: 'status', header: 'Status', cell: (r) => r.order_status.replaceAll('_', ' ') },
  { id: 'expiry', header: 'Expiry', cell: (r) => r.expiry_date ? formatDate(r.expiry_date) : '—' },
]
const field = 'rounded-md border bg-background px-3 py-2 text-sm'

function downloadReport(bytes: Uint8Array, name: string, type: string) {
  const url = URL.createObjectURL(new Blob([new Uint8Array(bytes).buffer], { type }))
  const link = document.createElement('a')
  link.href = url; link.download = name; link.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function totals(rows: ProductionDemand[], value: (r: ProductionDemand) => number) {
  const units = new Map<string, number>()
  for (const row of rows) units.set(row.unit, (units.get(row.unit) ?? 0) + value(row))
  return [...units].map(([unit, qty]) => formatQty(qty, unit)).join(' · ') || '—'
}

export default function SalesProductionWorkspacePage() {
  const { has } = usePermissions()
  const [params] = useSearchParams()
  const [chosen, setChosen] = useState(() => new Set((params.get('orders') ?? '').split(',').filter((x) => /^[\da-f-]{36}$/i.test(x))))
  const [scope, setScope] = useState(() => [...chosen].sort())
  const [search, setSearch] = useState('')
  const [term, setTerm] = useState('')
  const [status, setStatus] = useState<OrderStatusFilter>('OPEN')
  const [page, setPage] = useState(0)
  const [group, setGroup] = useState<'PO' | 'SKU' | 'COLLECTION' | 'PRODUCTION'>('PO')
  const [productSearch, setProductSearch] = useState('')
  const [metric, setMetric] = useState('')
  const [categoryFilter, setCategoryFilter] = useState<ProductionCategory | ''>('')
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [classPicked, setClassPicked] = useState<Set<string>>(new Set())
  const [nextClass, setNextClass] = useState<ProductionCategory>('UNCLASSIFIED')
  const [collection, setCollection] = useState('')
  const [basis, setBasis] = useState<QuantityBasis>('outstanding')
  const [mode, setMode] = useState<ReportMode>('COMBINED')
  const [sort, setSort] = useState<'collection' | 'sku'>('collection')
  const [landscape, setLandscape] = useState(false)
  const [snapshot, setSnapshot] = useState('')
  const [format, setFormat] = useState<'pdf' | 'xlsx' | 'both'>('both')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [confirmProduction, setConfirmProduction] = useState<ConsolidatedPlan | null>(null)
  const [productionRequest, setProductionRequest] = useState('')
  const readSales = has('sales_orders.read')
  const canExport = has('customer_po_reports.export')
  const canClassify = has('products.update')
  const canProduce = has('production_order.create') && has('production_plan.create')
  const filters = { search: term, status, customerId: null, source: null, from: null, to: null }
  const orderList = useAsync(() => readSales ? fetchOrdersPage(filters, page, 50) : Promise.resolve({ rows: [], total: 0 }), [readSales, term, status, page])
  const data = useAsync(async () => {
    if (!scope.length || !readSales) return null
    const [lines, fd] = await Promise.all([
      planningRpc<ProductionDemand[]>('production_sales_workspace_metadata', { p_ids: scope }),
      scope.length <= 100 ? fetchProductionFulfilment(scope) : Promise.resolve(null),
    ])
    return { lines, fd, plan: fd ? planFulfilment(fd) : null }
  }, [scope, readSales])
  const reports = useAsync(() => scope.length && canExport && readSales
    ? planningRpc<ReportState>('production_report_revision', { p_ids: scope, p_basis: basis, p_save: false }) : Promise.resolve(null),
  [scope, canExport, readSales, basis])
  const lines = data.data?.lines ?? []
  const planned = new Map<string, LinePlan>(data.data?.plan?.lines.map((l) => [l.line.id, l]) ?? [])
  const filtered = lines.filter((l) => (!categoryFilter || l.category === categoryFilter) &&
    [l.po, l.destination ?? '', l.sku, l.product_name, l.ean ?? '', l.collection ?? ''].some((v) => v.toLowerCase().includes(productSearch.trim().toLowerCase())))
  const groups = new Map<string, ProductionDemand[]>()
  const unitsInProduction = (row: ProductionDemand) => planned.get(row.line_id)?.allocated_production ?? 0
  const toProduce = (row: ProductionDemand) => planned.get(row.line_id)?.to_produce ?? row.net
  const metrics: Record<string, (row: ProductionDemand) => number> = {
    'Accepted': (r) => r.accepted, 'Customer outstanding': (r) => r.outstanding ?? 0, 'ERP open': (r) => r.open,
    'Ready to dispatch': (r) => r.ready, 'Allocated production': unitsInProduction, 'Dispatched': (r) => r.dispatched, 'Cancelled': (r) => r.cancelled,
    'To manufacture': (r) => r.category === 'MANUFACTURING' ? toProduce(r) : 0,
    'To assemble': (r) => r.category === 'ASSEMBLING' ? toProduce(r) : 0,
    'To outsource': (r) => r.category === 'OUTSOURCING' ? toProduce(r) : 0,
    'Uncovered or short': (r) => planned.get(r.line_id)?.shortage ?? r.net,
  }
  const drilldown = metric ? filtered.filter((r) => metrics[metric](r) > 0) : []
  for (const row of filtered) {
    const key = group === 'PO' ? row.sales_order_id : group === 'SKU' ? row.product_id : row.collection ?? ''
    const rows = groups.get(key) ?? []
    rows.push(row)
    groups.set(key, rows)
  }
  const production = [...new Map((data.data?.fd?.production ?? []).map((r) => [r.id, r])).values()]
  const [batch, setBatch] = useState<Set<string>>(new Set())
  const selectable = (row: ProductionDemand) => row.net > 0 && (row.category === 'MANUFACTURING' || row.category === 'ASSEMBLING')
  async function run(action: () => Promise<void>) {
    setBusy(true); setError(null); setMessage('')
    try { await action() } catch (e) { setError(describeDataError(e)) } finally { setBusy(false) }
  }
  function reload() { data.reload(); reports.reload() }

  if (!readSales) return <PageHeader title="Sales and production planning" description="Sales order access is required for this workspace." />
  return <>
    <PageHeader title="Sales and production planning" actions={<Button variant="outline" asChild><Link to="/production/orders">Production orders</Link></Button>} />
    <div className="space-y-4">
      {(error || data.error || reports.error) && <p className="text-sm text-shortage" role="alert">{error ?? describeDataError(data.error ?? reports.error)}</p>}
      {message && <p role="status" className="text-sm">{message}</p>}
      <CancellationReviewQueue />
      <details className="rounded-lg border p-3" open={!scope.length || undefined}>
        <summary className="cursor-pointer text-sm font-medium">Sales order selection · {chosen.size} selected</summary>
        <div className="space-y-2 pt-3">
          <form onSubmit={(e) => { e.preventDefault(); setPage(0); setTerm(search) }} className="flex flex-wrap gap-2">
            <Input className="max-w-72" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Sales order, customer or PO" aria-label="Find sales orders" />
            <select className={field} aria-label="Order status" value={status ?? ''} onChange={(e) => { setPage(0); setStatus((e.target.value || null) as OrderStatusFilter) }}>
              <option value="OPEN">Open orders</option><option value="">All statuses</option><option value="CANCELLED">Cancelled</option><option value="FULFILLED">Fulfilled</option><option value="ON_HOLD">On hold</option>
            </select>
            <Button type="submit" variant="outline">Find</Button>
            <Button type="button" variant="outline" disabled={busy || !orderList.data?.total} onClick={() => void run(async () => {
              const all = new Set(chosen)
              const total = orderList.data?.total ?? 0
              if (total > 500) throw new Error('Narrow the current filters to 500 sales orders or fewer.')
              for (let offset = 0; offset < total; offset += 50) {
                const result = await fetchOrdersPage(filters, offset / 50, 50)
                result.rows.forEach((row) => all.add(row.id))
              }
              setChosen(all)
            })}>Select all matching</Button>
            <Button type="button" disabled={!chosen.size || chosen.size > 500 || busy} onClick={() => {
              setScope([...chosen].sort()); setPicked(new Set()); setClassPicked(new Set()); setBatch(new Set()); setSnapshot(''); setConfirmProduction(null)
            }}>Plan selected orders</Button>
          </form>
          <DataTable columns={orderColumns} data={orderList.data?.rows ?? []} getRowId={(r) => r.id} loading={orderList.loading}
            error={orderList.error ? new Error(describeDataError(orderList.error)) : null} pageSize={50}
            emptyState={{ icon: ClipboardList, title: 'No matching sales orders', description: 'Change the search or order status.' }}
            selection={{ selected: chosen, onChange: setChosen, noun: 'sales orders' }} />
          <div className="flex items-center gap-2 text-sm">
            <Button variant="outline" size="sm" disabled={page === 0 || orderList.loading} onClick={() => setPage((p) => p - 1)}>Previous</Button>
            <span>Page {page + 1} · {orderList.data?.total ?? 0} matching</span>
            <Button variant="outline" size="sm" disabled={(page + 1) * 50 >= (orderList.data?.total ?? 0) || orderList.loading} onClick={() => setPage((p) => p + 1)}>Next</Button>
          </div>
        </div>
      </details>
      {data.loading && <p role="status" className="text-sm">Loading demand and production coverage…</p>}
      {!!scope.length && <>
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
          {Object.entries(metrics).map(([label, value]) => <Card key={label}><CardContent className="py-3">
            <button type="button" aria-pressed={metric === label} onClick={() => setMetric((old) => old === label ? '' : label)} className="text-sm font-medium hover:underline">{label}</button>
            <p className="text-lg">{totals(filtered, value)}</p></CardContent></Card>)}
        </div>
        {metric && <Card><CardContent className="space-y-2 pt-4">
          <h2 className="font-medium">{metric} by PO and SKU</h2>
          {!drilldown.length ? <p className="text-sm">No matching quantities in this selection.</p> : <div className="max-h-72 overflow-auto"><table className="w-full text-sm">
            <thead><tr className="text-left"><th className="p-2">Customer PO</th><th className="p-2">SKU</th><th className="p-2">Product</th><th className="p-2">Quantity</th></tr></thead>
            <tbody>{drilldown.map((r) => <tr key={r.line_id} className="border-t"><td className="p-2"><Link className="underline" to={`/sales/orders/${r.sales_order_id}`}>{r.po}</Link></td>
              <td className="p-2">{r.sku}</td><td className="p-2">{r.product_name}</td><td className="p-2">{formatQty(metrics[metric](r), r.unit)}</td></tr>)}</tbody>
          </table></div>}
        </CardContent></Card>}
        {scope.length <= 100 ? <Link className="text-sm underline" to={`/sales/fulfilment?orders=${scope.join(',')}`}>Open full fulfilment dashboard and operational exports</Link>
          : <p className="text-sm">Detailed stock and component coverage is available for up to 100 orders together.</p>}
        <section className="space-y-3" id="production-demand">
          <div className="flex flex-wrap items-center gap-2">
            {([['PO', 'Sales order-wise'], ['SKU', 'Consolidated SKU-wise'], ['COLLECTION', 'Collection-wise'], ['PRODUCTION', 'Individual production orders']] as const)
              .map(([key, label]) => <Button key={key} variant={group === key ? 'default' : 'outline'} onClick={() => setGroup(key)}>{label}</Button>)}
            <Input className="max-w-64" value={productSearch} onChange={(e) => setProductSearch(e.target.value)} placeholder="SKU, EAN, PO, collection, destination" aria-label="Search selected demand" />
            <select className={field} aria-label="Production category" value={categoryFilter} onChange={(e) => setCategoryFilter(e.target.value as ProductionCategory | '')}>
              <option value="">All production categories</option>{Object.entries(CATEGORIES).map(([key, text]) => <option key={key} value={key}>{text}</option>)}
            </select>
          </div>
          {canProduce && picked.size > 0 && <Card className="sticky top-0 z-10"><CardContent className="flex flex-wrap items-center gap-2 py-3">
            <span className="text-sm">{picked.size} demand lines · {totals(lines.filter((l) => picked.has(l.line_id)), (r) => r.net)} uncovered</span>
            <Button variant="outline" disabled={busy} onClick={() => { setPicked(new Set()); setConfirmProduction(null) }}>Clear</Button>
            {confirmProduction ? <Button disabled={busy} onClick={() => void run(async () => {
              const result = await planningRpc<ConsolidatedResult>('sales_create_consolidated_production',
                { p_lines: [...picked], p_request: productionRequest, p_confirmed_plan: confirmProduction.token })
              if (result.status === 'RECONFIRM') {
                setConfirmProduction(result.plan)
                setProductionRequest(crypto.randomUUID())
                setMessage('Demand or eligible stock changed. Review and confirm the updated plan.')
                return
              }
              setMessage(result.orders.length ? 'Created ' + result.orders.map((r) => r.production_order_number).join(', ') + '.' : 'Available finished stock covered all remaining demand.')
              setPicked(new Set()); setConfirmProduction(null); reload()
            })}>Confirm stock reservation and net production</Button>
              : <Button disabled={busy || picked.size > 500} onClick={() => void run(async () => {
                const plan = await planningRpc<ConsolidatedPlan>('sales_preview_consolidated_production', { p_lines: [...picked] })
                setProductionRequest(crypto.randomUUID())
                setConfirmProduction(plan)
              })}>Review consolidated creation</Button>}
            {confirmProduction && <div className="max-h-72 w-full overflow-auto">
              <table className="w-full text-left text-xs">
                <thead><tr>{['PO / order', 'SKU', 'Warehouse', 'Open', 'Reserved', 'In production', 'Stock to reserve', 'Net to produce'].map((label) =>
                  <th key={label} className="px-2 py-1">{label}</th>)}</tr></thead>
                <tbody>{confirmProduction.rows.map((row) => <tr key={row.line} className="border-t">
                  {[row.po ?? row.sales_order_number, row.sku, row.warehouse_code, row.open, row.reserved, row.allocated, row.stock, row.quantity].map((value, index) =>
                    <td key={index} className="px-2 py-1">{value}</td>)}
                </tr>)}</tbody>
              </table>
            </div>}
          </CardContent></Card>}
          {group === 'PRODUCTION' ? <>
            {batch.size > 0 && <ProductionBatch ids={[...batch]} key={[...batch].sort().join(',')} onApplied={reload} />}
            <ul className="divide-y rounded-lg border">{production.map((r) => <li key={r.id} className="flex items-center gap-3 p-3 text-sm">
              <input type="checkbox" aria-label={`Select ${r.production_order_number}`} checked={batch.has(r.id)}
                onChange={(e) => setBatch((prior) => { const next = new Set(prior); if (e.target.checked) next.add(r.id); else next.delete(r.id); return next })} />
              <Link className="underline" to={`/production/orders/${r.id}`}>{r.production_order_number}</Link> {r.sku} · {r.status.replaceAll('_', ' ')}
            </li>)}</ul>
          </> : [...groups.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([key, rows]) => {
            const first = rows[0]
            const fdOrder = data.data?.fd?.orders.find((o) => o.id === first.sales_order_id)
            const label = group === 'PO' ? `${first.po}${fdOrder ? ` · ${fdOrder.customer_name} · ${fdOrder.sales_order_number}${fdOrder.expiry_date ? ` · Expires ${formatDate(fdOrder.expiry_date)}` : ''}` : ''}`
              : group === 'SKU' ? `${first.sku} · ${first.product_name}` : first.collection ?? 'Collection unassigned'
            const eligible = rows.filter(selectable)
            return <details key={key} className="rounded-lg border"><summary className="cursor-pointer p-3 text-sm font-medium">
              {label} · {totals(rows, (r) => r.open)} open · {totals(rows, unitsInProduction)} in production
            </summary>
              <div className="space-y-2 overflow-x-auto px-3 pb-3">
                {canProduce && eligible.length > 0 && <Button variant="outline" size="sm" onClick={() => {
                  setPicked((old) => new Set([...old, ...eligible.map((r) => r.line_id)])); setConfirmProduction(null)
                }}>Select eligible demand in group</Button>}
                <table className="w-full text-sm"><thead><tr className="text-left">{['Product / PO', 'Category', 'Gross', 'ERP open', 'Ready', 'Available estimate', 'Allocated production', 'Net estimate', 'BOM / shortages', 'Select'].map((h) => <th className="p-2" key={h}>{h}</th>)}</tr></thead>
                  <tbody>{rows.map((r) => {
                    const line = planned.get(r.line_id)
                    return <tr key={r.line_id} className="border-t">
                      <td className="p-2"><Link className="underline" to={`/sales/orders/${r.sales_order_id}`}>{r.po}</Link><br />{r.sku} · {r.product_name}<br /><span className="text-xs text-muted-foreground">{r.ean || '—'} · {r.collection ?? 'Unassigned'}</span></td>
                      <td className="p-2">{CATEGORIES[r.category]}{r.category === 'UNCLASSIFIED' && ' · Review required'}{r.review_required && ' · Outstanding review required'}</td><td className="p-2">{r.outstanding ?? '—'}</td><td className="p-2">{formatQty(r.open, r.unit)}</td>
                      <td className="p-2">{r.ready}</td><td className="p-2">{line?.unreserved_stock ?? '—'}</td>
                      <td className="p-2">{line?.allocated_production ?? '—'}{line?.production_orders.map((o) => <Link className="block underline" key={o.id} to={`/production/orders/${o.id}`}>{o.production_order_number}</Link>)}</td>
                      <td className="p-2">{line?.to_produce ?? r.net}</td>
                      <td className="p-2">{line?.components.length ? <details><summary>{line.bom?.bom_code} v{line.bom?.version} · {line.components.length} components</summary>
                        <ul>{line.components.map((c) => <li key={c.product_id}>{c.sku} · {c.required} required · {c.shortage} short</li>)}</ul></details> : '—'}</td>
                      <td className="p-2 space-y-2">
                        {canProduce && selectable(r) && <label className="flex gap-1"><input type="checkbox" checked={picked.has(r.line_id)} onChange={(e) => {
                          setPicked((old) => { const next = new Set(old); if (e.target.checked) next.add(r.line_id); else next.delete(r.line_id); return next }); setConfirmProduction(null)
                        }} /> Demand</label>}
                        {canClassify && <label className="flex gap-1"><input type="checkbox" checked={classPicked.has(r.product_id)} onChange={(e) =>
                          setClassPicked((old) => { const next = new Set(old); if (e.target.checked) next.add(r.product_id); else next.delete(r.product_id); return next })} /> Classify</label>}
                      </td>
                    </tr>
                  })}</tbody>
                </table>
              </div>
            </details>
          })}
        </section>
        {canClassify && classPicked.size > 0 && <Card><CardContent className="flex flex-wrap items-end gap-2 pt-4">
          <label className="block text-sm">Category for {classPicked.size} products<select className={field + ' block'} value={nextClass}
            onChange={(e) => setNextClass(e.target.value as ProductionCategory)}>{Object.entries(CATEGORIES).map(([key, text]) => <option key={key} value={key}>{text}</option>)}</select></label>
          <label className="text-sm">Collection<Input value={collection} onChange={(e) => setCollection(e.target.value)} /></label>
          <Button disabled={busy} onClick={() => void run(async () => {
            await planningRpc('production_set_reporting_classes', { p_items: [...classPicked].map((id) => ({ product_id: id, category: nextClass, collection: collection || null })) })
            setClassPicked(new Set()); reload(); setMessage('Product reporting classifications saved.')
          })}>Save classifications</Button>
        </CardContent></Card>}
        {canExport && <Card><CardContent className="space-y-3 pt-4">
          <h2 className="font-medium">Production reports and revisions</h2>
          <div className="flex flex-wrap gap-2">
            <select className={field} value={basis} aria-label="Report quantity basis" onChange={(e) => { setBasis(e.target.value as QuantityBasis); setSnapshot('') }}>
              {Object.entries(BASIS).map(([key, text]) => <option key={key} value={key}>{text}</option>)}
            </select>
            <select className={field} aria-label="Report content" value={mode} onChange={(e) => setMode(e.target.value as ReportMode)}>
              <option value="COMBINED">Combined shop-floor report</option>
              {Object.entries(CATEGORIES).map(([key, text]) => <option key={key} value={key}>{text}</option>)}
              <option value="CHANGES">Revision change report</option>
            </select>
            <select className={field} aria-label="Report sorting" value={sort} onChange={(e) => setSort(e.target.value as 'sku' | 'collection')}><option value="collection">Collection then SKU</option><option value="sku">SKU</option></select>
            <select className={field} aria-label="Report page size" value={landscape ? 'landscape' : 'portrait'} onChange={(e) => setLandscape(e.target.value === 'landscape')}><option value="portrait">A4 portrait</option><option value="landscape">A4 landscape</option></select>
            <select className={field} aria-label="Report file format" value={format} onChange={(e) => setFormat(e.target.value as typeof format)}>
              <option value="both">PDF and Excel</option><option value="pdf">PDF</option><option value="xlsx">Excel</option>
            </select>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <select className={field} aria-label="Report revision" value={snapshot} onChange={(e) => setSnapshot(e.target.value)}>
              <option value="">Save and export current demand</option>
              {reports.data?.history.map((r) => <option key={r.id} value={r.id}>Revision {r.revision} · {formatDateTime(r.created_at)}{r.id === reports.data?.latest_id ? ' · Latest saved' : ''}</option>)}
            </select>
            <Button disabled={busy || reports.loading} onClick={() => void run(async () => {
              const id = snapshot || (await planningRpc<ReportState>('production_report_revision', { p_ids: scope, p_basis: basis, p_save: true })).latest_id
              const saved = await planningRpc<ProductionSnapshot | null>('production_report_snapshot', { p_id: id })
              if (!saved) throw new Error('Report revision is unavailable.')
              const options = { mode, landscape, sort }
              const prefix = `alton-production-${mode.toLowerCase()}-r${saved.revision}`
              if (format !== 'xlsx') {
                const fonts = await loadPdfFonts()
                downloadReport(await shopPdf(saved, { ...options, fonts, rasterizer: fonts ? canvasRasterizer() : null }), prefix + '.pdf', 'application/pdf')
              }
              if (format !== 'pdf') downloadReport(await shopWorkbook(saved, options), prefix + '.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
              reports.reload()
            })}>Export report</Button>
            {reports.data?.stale && <span className="text-sm text-muted-foreground">Current demand differs from the latest saved revision.</span>}
          </div>
        </CardContent></Card>}
      </>}
    </div>
  </>
}
