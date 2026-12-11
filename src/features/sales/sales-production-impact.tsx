import { useState } from 'react'
import { Link } from 'react-router-dom'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { formatDateTime } from '@/lib/format'
import { describeDataError } from '@/lib/errors'
import { usePermissions } from '@/auth/use-permissions'
import { useAsync } from '@/hooks/use-async'
import { ProductionBatch } from '@/features/production/production-batch'
import { planningRpc, type BatchImpact, type ProductionDemand } from '@/services/multi-po'
import { fetchOrdersPage } from '@/services/sales'

interface Line { id: string; sku: string; unit: string; ordered: number; cancelled: number; dispatched: number; cancellable: number; finished_reserved: number;
  materials_reserved: { product_id: string; unit: string; quantity: number }[] | null }
interface Impact {
  status: string
  source: string | null
  reason: string | null
  lines: Line[]
  cases: { id: string; line_id: string | null; source: string; created_at: string; reviewed_at: string | null; resolution: string | null; details: { previous_cancelled?: number; quantity_cancelled?: number; completed_stock_review_quantity?: number } }[]
  production: (BatchImpact & { other_active_allocations: number; protected_demand: number; issues: { id: string; sku: string; quantity: number; unit: string }[] })[] | null
  outsourcing: { id: string; status: string; product_id: string; number: string; supplier: string; due: string; unit: string; open_quantity: number }[] | null
  revisions: { revision: number; approved_at: string; approved_by: string | null; reason: string | null; changes: { sku: string; delta: number }[] }[]
}

export function SalesProductionImpact({ orderId, refreshToken, onChanged }: { orderId: string; refreshToken: number; onChanged: () => void }) {
  const { has } = usePermissions()
  const impact = useAsync(() => planningRpc<Impact>('sales_production_impact', { p_order: orderId }), [orderId, refreshToken])
  const [line, setLine] = useState('')
  const [qty, setQty] = useState('')
  const [reason, setReason] = useState('')
  const [reviewCase, setReviewCase] = useState('')
  const [resolution, setResolution] = useState('')
  const [orders, setOrders] = useState<Set<string>>(new Set())
  const [reallocate, setReallocate] = useState('')
  const [sourceStockLine, setSourceStockLine] = useState('')
  const [moveReason, setMoveReason] = useState('')
  const [reduce, setReduce] = useState('')
  const [newPlan, setNewPlan] = useState('')
  const [planReason, setPlanReason] = useState('')
  const [planKey, setPlanKey] = useState('')
  const [unused, setUnused] = useState<{ id: string; sku: string; quantity: number; unit: string } | null>(null)
  const [unusedReason, setUnusedReason] = useState('')
  const [verified, setVerified] = useState(false)
  const [returnKey, setReturnKey] = useState('')
  const [targetSearch, setTargetSearch] = useState('')
  const [targets, setTargets] = useState<ProductionDemand[]>([])
  const [target, setTarget] = useState('')
  const [moveQty, setMoveQty] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [message, setMessage] = useState('')
  const [request, setRequest] = useState('')
  const [moveRequest, setMoveRequest] = useState('')
  const data = impact.data
  const selectedLine = data?.lines.find((l) => l.id === line)
  const batch = data?.production?.filter((o) => orders.has(o.id) && o.protected_demand === 0) ?? []

  async function run(operation: () => Promise<void>) {
    setBusy(true); setError(null); setMessage('')
    try { await operation() } catch (e) { setError(describeDataError(e)) } finally { setBusy(false) }
  }
  function refresh() { impact.reload(); onChanged() }

  return <Card id="production-impact"><CardContent className="space-y-4 pt-4">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="font-medium">Production and Reservation Impact</h2>
      {has('manufacturing.read') && <Link className="text-sm underline" to={`/sales/production-planning?orders=${orderId}`}>Open production workspace</Link>}
    </div>
    {(error || impact.error) && <p role="alert" className="text-sm text-shortage">{error ?? describeDataError(impact.error)}</p>}
    {message && <p role="status" className="text-sm">{message}</p>}
    {impact.loading && !data && <p role="status" className="text-sm">Loading impact…</p>}
    {data && <>
      {data.reason && <p className="text-sm">{data.source === 'AUTO_EXPIRY' ? 'Automatic expiry' : 'Cancellation'} · {data.reason}</p>}
      <details><summary className="cursor-pointer text-sm font-medium">Line quantities and reservations</summary>
        <div className="overflow-x-auto"><table className="mt-2 w-full text-sm">
          <thead><tr className="text-left">{['SKU', 'Ordered', 'Cancelled', 'Dispatched', 'Finished goods reserved', 'Raw material reservations', 'Eligible to cancel'].map((h) => <th className="p-2" key={h}>{h}</th>)}</tr></thead>
          <tbody>{data.lines.map((l) => <tr key={l.id} className="border-t">
            <td className="p-2">{l.sku} · {l.unit}</td><td className="p-2">{l.ordered}</td><td className="p-2">{l.cancelled}</td>
            <td className="p-2">{l.dispatched}</td><td className="p-2">{l.finished_reserved}</td>
            <td className="p-2">{l.materials_reserved?.map((m) => `${m.quantity} ${m.unit}`).join(' · ') || '—'}</td><td className="p-2">{l.cancellable}</td>
          </tr>)}</tbody>
        </table></div>
      </details>
      {has('sales_orders.cancel') && data.lines.some((l) => l.cancellable > 0) && !['FULFILLED', 'CANCELLED'].includes(data.status) && <details>
        <summary className="cursor-pointer text-sm font-medium">Cancel part of an order</summary>
        <form className="mt-2 grid items-end gap-2 sm:grid-cols-2 lg:grid-cols-4" onSubmit={(e) => {
          e.preventDefault(); void run(async () => {
            await planningRpc('sales_line_cancel_quantity', { p_order: orderId, p_line: line, p_quantity: Number(qty), p_reason: reason, p_request: request })
            setLine(''); setQty(''); setReason(''); setMessage('Sales line cancellation saved. Review the production impact below.'); refresh()
          })
        }}>
          <label className="text-sm">Sales order line<select className="block w-full rounded border bg-background p-2" value={line}
            onChange={(e) => { setLine(e.target.value); setRequest(crypto.randomUUID()); setQty('') }}>
            <option value="">Choose line</option>{data.lines.filter((l) => l.cancellable > 0).map((l) => <option key={l.id} value={l.id}>{l.sku} · {l.cancellable} {l.unit} eligible</option>)}
          </select></label>
          <label className="text-sm">Quantity to cancel<Input value={qty} onChange={(e) => setQty(e.target.value)} type="number" min="0.001" step="any" max={selectedLine?.cancellable} /></label>
          <label className="text-sm">Reason<Input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} /></label>
          <Button type="submit" disabled={busy || !selectedLine || !(Number(qty) > 0) || Number(qty) > (selectedLine?.cancellable ?? 0) || reason.trim().length < 3}>Confirm line cancellation</Button>
        </form>
      </details>}
      {data.production && data.production.length > 0 && <div className="space-y-2">
        <h3 className="text-sm font-medium">Linked production</h3>
        <ul className="space-y-2">{data.production.map((o) => <li key={o.id} className="rounded border p-2 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            {o.protected_demand === 0 && <input type="checkbox" aria-label={`Select ${o.number}`} checked={orders.has(o.id)}
              onChange={(e) => setOrders((old) => { const next = new Set(old); if (e.target.checked) next.add(o.id); else next.delete(o.id); return next })} />}
            <Link className="underline" to={`/production/orders/${o.id}`}>{o.number}</Link> · {o.status?.replaceAll('_', ' ')} · {o.quantity} planned · {o.completed} complete
            {o.protected_demand > 0 && <span>? {o.protected_demand} units of demand protected</span>}
            {o.other_active_allocations > 0 && <span>· {o.other_active_allocations} other active sales allocations</span>}
          </div>
          <p className="text-muted-foreground">{o.materials?.map((m) => `${m.reserved} ${m.unit} reserved · ${m.issued} ${m.unit} issued`).join(' / ')}</p>
          {(o.posted_issue || o.posted_output) && <p className="text-sm">Review posted material and output against the physical count before recording a return.</p>}
          {has('production_exception.approve') && o.protected_demand === 0 && !o.posted_output && o.issues?.map((issue) =>
            <Button key={issue.id} size="sm" variant="outline" onClick={() => {
              setUnused(issue); setUnusedReason(''); setVerified(false); setReturnKey(crypto.randomUUID())
            }}>Review unused issue · {issue.sku} · {issue.quantity} {issue.unit}</Button>)}
          {!['CANCELLED', 'COMPLETED', 'ON_HOLD'].includes(o.status ?? '') && has('production_plan.create') && has('production_order.update') &&
            <Button size="sm" variant="outline" onClick={() => { setReallocate(o.id); setSourceStockLine(''); setTargets([]); setTarget(''); setMoveQty(''); setMoveRequest(crypto.randomUUID()) }}>Reallocate available production</Button>}
          {['DRAFT','PENDING_APPROVAL','APPROVED','MATERIALS_RESERVED'].includes(o.status ?? '') && !o.posted_issue && !o.posted_output && Number(o.quantity) > o.protected_demand && has('production_order.update') && has('production_plan.create') && <Button size="sm" variant="outline" onClick={() => {
            setReduce(o.id); setNewPlan(''); setPlanReason(''); setPlanKey(crypto.randomUUID())
          }}>Reduce excess plan</Button>}
        </li>)}</ul>
        {unused && <form className="space-y-2 rounded border p-3" onSubmit={(e) => {
          e.preventDefault(); void run(async () => {
            await planningRpc('sales_return_verified_unused_issue', { p_sales_order: orderId, p_issue: unused.id, p_quantity: unused.quantity,
              p_reason: unusedReason, p_verified: verified, p_request: returnKey })
            setUnused(null); setMessage('The verified unused issue was returned through the stock ledger.'); refresh()
          })
        }}>
          <p className="text-sm">Return {unused.quantity} {unused.unit} of {unused.sku} to the original lot and location.</p>
          <label className="flex gap-2 text-sm"><input type="checkbox" checked={verified} onChange={(e) => setVerified(e.target.checked)} />I verified that the entire issue is physically unused and available to return.</label>
          <label className="text-sm">Verification details<Input maxLength={500} value={unusedReason} onChange={(e) => setUnusedReason(e.target.value)} /></label>
          <Button type="submit" disabled={busy || !verified || unusedReason.trim().length < 5}>Confirm verified return</Button>
        </form>}
        {reduce && <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => {
          e.preventDefault(); void run(async () => {
            await planningRpc('sales_production_reduce_plan', { p_order: reduce, p_quantity: Number(newPlan), p_reason: planReason, p_request: planKey })
            setReduce(''); setMessage('Planned quantity reduced.'); refresh()
          })
        }}>
          <label className="text-sm">New planned quantity<Input type="number" min="0.001" step="any" value={newPlan} onChange={(e) => setNewPlan(e.target.value)} /></label>
          <label className="text-sm">Reason<Input value={planReason} onChange={(e) => setPlanReason(e.target.value)} /></label>
          <Button type="submit" disabled={busy || !(Number(newPlan) > 0) || planReason.trim().length < 3}>Confirm plan reduction</Button>
        </form>}
      </div>}
      {has('sales_orders.update') && has('inventory.read') && data.lines.some((l) => l.cancelled > 0) && <label className="block text-sm">Reallocate available finished goods after cancellation
        <select className="block rounded border bg-background p-2" value={sourceStockLine} onChange={(e) => {
          setSourceStockLine(e.target.value); setReallocate(''); setTargets([]); setTarget(''); setMoveReason(''); setMoveQty(''); setMoveRequest(crypto.randomUUID())
        }}><option value="">Choose cancelled source line</option>{data.lines.filter((l) => l.cancelled > 0).map((l) => <option key={l.id} value={l.id}>{l.sku} ? {l.cancelled} {l.unit} cancelled</option>)}</select>
      </label>}
      {(reallocate || sourceStockLine) && <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => {
          e.preventDefault(); void run(async () => {
            if (sourceStockLine) await planningRpc('sales_reallocate_released_stock', { p_source_line: sourceStockLine, p_target_line: target, p_quantity: Number(moveQty), p_reason: moveReason, p_request: moveRequest })
            else await planningRpc('sales_production_reallocate', { p_order: reallocate, p_target_line: target, p_quantity: Number(moveQty), p_request: moveRequest })
            setReallocate(''); setSourceStockLine(''); setMessage('Allocation saved.'); refresh()
          })
        }}>
          <label className="text-sm">Find target sales order<Input value={targetSearch} onChange={(e) => setTargetSearch(e.target.value)} /></label>
          <Button type="button" variant="outline" disabled={busy || !targetSearch.trim()} onClick={() => void run(async () => {
            const matching = await fetchOrdersPage({ search: targetSearch, status: 'OPEN', source: null, customerId: null, from: null, to: null }, 0, 25)
            const ids = matching.rows.map((o) => o.id)
            setTargets(ids.length ? await planningRpc<ProductionDemand[]>('production_sales_workspace_metadata', { p_ids: ids }) : [])
          })}>Find lines</Button>
          <label className="text-sm">Target demand<select className="block rounded border bg-background p-2" value={target} onChange={(e) => setTarget(e.target.value)}>
            <option value="">Choose a line</option>{targets.filter((r) => r.net > 0).map((r) => <option key={r.line_id} value={r.line_id}>{r.po} · {r.sku} · {r.net} uncovered</option>)}
          </select></label>
          <label className="text-sm">Quantity<Input type="number" step="any" min="0.001" value={moveQty} onChange={(e) => setMoveQty(e.target.value)} /></label>
          {sourceStockLine && <label className="text-sm">Reason<Input value={moveReason} onChange={(e) => setMoveReason(e.target.value)} /></label>}
          <Button type="submit" disabled={busy || !target || !(Number(moveQty) > 0) || Boolean(sourceStockLine && moveReason.trim().length < 3)}>Confirm reallocation</Button>
        </form>}
      {batch.length > 0 && <ProductionBatch key={batch.map((b) => b.id).sort().join(',')} ids={batch.map((b) => b.id)}
        allowActions={['RELEASE', 'RELEASE_CANCEL']} onApplied={refresh} />}
      {!!data.outsourcing?.length && <details><summary className="cursor-pointer text-sm font-medium">Possible supplier commitments · {data.outsourcing.length}</summary>
        <ul className="text-sm">{data.outsourcing.map((o) => <li key={o.id}>{o.number} · {o.supplier} · {o.status.replaceAll('_', ' ')} · {o.open_quantity} {o.unit} open · Due {o.due}</li>)}</ul></details>}
      {!!data.cases.length && <details open={data.cases.some((c) => c.reviewed_at === null) || undefined}>
        <summary className="cursor-pointer text-sm font-medium">Cancellation review queue · {data.cases.filter((c) => !c.reviewed_at).length} pending</summary>
        <ul className="space-y-2 pt-2">{data.cases.map((c) => <li className="rounded border p-2 text-sm" key={c.id}>
          {formatDateTime(c.created_at)} · {data.lines.find((r) => r.id === c.line_id)?.sku ?? 'Sales order'} ·
          {c.details.quantity_cancelled !== undefined ? ` ${c.details.quantity_cancelled - (c.details.previous_cancelled ?? 0)} newly cancelled` : ''}
          {Number(c.details.completed_stock_review_quantity ?? 0) > 0 &&
            <span> · Completed stock requiring review {String(c.details.completed_stock_review_quantity)}</span>}
          {c.reviewed_at ? <span> · Reviewed · {c.resolution}</span> : has('production_exception.approve') && <>
            <Button size="sm" variant="ghost" onClick={() => { setReviewCase(c.id); setResolution('') }}>Record resolution</Button>
            {reviewCase === c.id && <div className="flex gap-2"><Input aria-label="Resolution" maxLength={1000} value={resolution} onChange={(e) => setResolution(e.target.value)} />
              <Button size="sm" disabled={busy || resolution.trim().length < 3} onClick={() => void run(async () => {
                await planningRpc('sales_production_impact_review', { p_case: c.id, p_resolution: resolution }); setReviewCase(''); impact.reload()
              })}>Save</Button></div>}
          </>}
        </li>)}</ul>
      </details>}
      {!!data.revisions.length && <details><summary className="cursor-pointer text-sm font-medium">Customer PO revisions · {data.revisions.length}</summary>
        <ul className="space-y-2 pt-2">{data.revisions.map((r) => <li key={r.revision} className="rounded border p-2 text-sm">
          Revision {r.revision} · {formatDateTime(r.approved_at)}{r.reason && ` · ${r.reason}`}
          {!!r.changes.length && <ul>{r.changes.map((c, j) => <li key={j}>{c.sku} · {c.delta > 0 ? '+' : ''}{c.delta}</li>)}</ul>}
        </li>)}</ul>
      </details>}
    </>}
  </CardContent></Card>
}
