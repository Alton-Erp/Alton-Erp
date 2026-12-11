import { useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { describeDataError } from '@/lib/errors'
import { usePermissions } from '@/auth/use-permissions'
import { downloadSheets } from '@/features/products/spreadsheet'
import { planningRpc, previewProductionBatch, PRODUCTION_BATCH_ACTIONS, type BatchImpact, type BatchResult, type ProductionBatchAction } from '@/services/multi-po'

const available = Object.keys(PRODUCTION_BATCH_ACTIONS) as ProductionBatchAction[]
const actualFields = { good_quantity: 'Good', rejected_quantity: 'Rejected', scrap_quantity: 'Scrap' } as const
type ActualField = keyof typeof actualFields
const permissions = {
  APPROVE: 'production_order.approve', RESERVE: 'production_material.reserve', RESERVE_AVAILABLE: 'production_material.reserve',
  RELEASE: 'production_material.reserve', START: 'production_order.update', HOLD: 'production_order.update', RESUME: 'production_order.update',
  RECALCULATE: 'production_order.update', COMPLETE: 'production_order.complete', CANCEL: 'production_order.cancel', RELEASE_CANCEL: 'production_order.cancel',
} as const

export function ProductionBatch({ ids, onApplied, allowActions = available }: { ids: string[]; onApplied: () => void; allowActions?: ProductionBatchAction[] }) {
  const { has } = usePermissions()
  const actions = allowActions.filter((a) => has(permissions[a]))
  const [chosen, setChosen] = useState<ProductionBatchAction | ''>('')
  const action = chosen || actions[0] || ''
  const [preview, setPreview] = useState<BatchImpact[]>([])
  const [results, setResults] = useState<BatchResult[]>([])
  const [note, setNote] = useState('')
  const [actual, setActual] = useState<Record<string, Partial<Record<ActualField, string>>>>({})
  const [batchNumbers, setBatchNumbers] = useState<Record<string, string>>({})
  const [expiryDates, setExpiryDates] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const requests = useRef<string[]>([])
  const eligible = preview.filter((r) => r.eligible)
  const units = new Map<string, number>()
  for (const r of preview) if (r.unit) units.set(r.unit, (units.get(r.unit) ?? 0) + (r.quantity ?? 0))
  const outputReady = action !== 'COMPLETE' || eligible.every((r) => Object.keys(actualFields).every((f) => {
    const value = actual[r.id]?.[f as ActualField]
    return value !== undefined && value !== '' && Number.isFinite(Number(value)) && Number(value) >= 0
  }))
  const withNote = action === 'CANCEL' || action === 'RELEASE_CANCEL' || action === 'HOLD'
  function reset() { setPreview([]); setResults([]); setActual({}); setBatchNumbers({}); setExpiryDates({}); setError(null); requests.current = [] }
  async function run(fn: () => Promise<void>) {
    setBusy(true); setError(null)
    try { await fn() } catch (e) { setError(describeDataError(e)) } finally { setBusy(false) }
  }
  async function loadImpact(chosenAction: ProductionBatchAction) {
    const rows: BatchImpact[] = []
    for (let i = 0; i < ids.length; i += 500) rows.push(...await previewProductionBatch(ids.slice(i, i + 500), chosenAction))
    return rows
  }
  return <div className="space-y-3">
    <Card className="sticky top-0 z-10"><CardContent className="flex flex-wrap items-center gap-2 py-3">
      <span className="text-sm font-medium">{ids.length} selected</span>
      {[...units].map(([unit, quantity]) => <span key={unit} className="text-sm text-muted-foreground">{quantity} {unit}</span>)}
      {actions.length > 0 && <><label className="sr-only" htmlFor="production-batch-action">Bulk action</label>
        <select id="production-batch-action" className="rounded border bg-background p-2 text-sm" disabled={busy} value={action}
          onChange={(e) => { setChosen(e.target.value as ProductionBatchAction); reset() }}>
          {actions.map((value) => <option value={value} key={value}>{PRODUCTION_BATCH_ACTIONS[value]}</option>)}
        </select>
        <Button disabled={busy || !action} onClick={() => void run(async () => { reset(); if (action) setPreview(await loadImpact(action)) })}>Preview impact</Button>
      </>}
      <Button variant="outline" disabled={busy} onClick={() => void run(async () => {
        const rows = preview.length ? preview : await loadImpact('RELEASE')
        await downloadSheets([{ name: 'Production orders', rows: [['Order', 'Status', 'Planned', 'Unit', 'Good'], ...rows.map((r) => [r.number ?? r.id, r.status ?? '', r.quantity ?? 0, r.unit ?? '', r.completed ?? 0])] }], 'selected-production-orders', 'xlsx')
      })}>Export selection</Button>
    </CardContent></Card>
    {error && <p role="alert" className="text-sm text-shortage">{error}</p>}
    {preview.length > 0 && <Card><CardContent className="space-y-3 pt-4">
      <p className="text-sm"><strong>{eligible.length}</strong> eligible · <strong>{preview.length - eligible.length}</strong> blocked</p>
      <div className="overflow-x-auto"><table className="w-full text-sm">
        <thead><tr className="text-left">{['Order', 'Status', 'Planned', 'Materials reserved / issued', 'Linked sales demand', 'Eligibility', ...(action === 'COMPLETE' ? ['Actual output'] : [])].map((h) => <th className="p-2" key={h}>{h}</th>)}</tr></thead>
        <tbody>{preview.map((r) => <tr className="border-t" key={r.id}>
          <td className="p-2"><Link className="underline" to={`/production/orders/${r.id}`}>{r.number ?? r.id}</Link></td>
          <td className="p-2">{r.status}</td><td className="p-2">{r.quantity} {r.unit}</td>
          <td className="p-2">{!r.materials?.length ? '—' : r.materials.map((m) => `${m.reserved} / ${m.issued} ${m.unit}`).join(', ')}</td>
          <td className="p-2">{r.allocations?.map((a) => <Link className="mr-2 underline" key={a.line_id} to={`/sales/orders/${a.sales_order_id}`}>{a.quantity} allocated · {a.finished_reserved} FG reserved</Link>)}</td>
          <td className="p-2">{r.eligible ? 'Eligible' : r.reason}</td>
          {action === 'COMPLETE' && <td className="p-2">{r.eligible && <div className="grid min-w-56 grid-cols-3 gap-2">
            {(Object.keys(actualFields) as ActualField[]).map((f) => <label key={f} className="text-xs">{actualFields[f]}<Input type="number" min={0} step="any" value={actual[r.id]?.[f] ?? ''} disabled={busy || results.some((v) => v.id === r.id && v.status === 'SUCCEEDED')}
              onChange={(e) => setActual((old) => ({ ...old, [r.id]: { ...old[r.id], [f]: e.target.value } }))} /></label>)}
            <label className="col-span-2 text-xs">Batch number<Input value={batchNumbers[r.id] ?? ''} onChange={(e) => setBatchNumbers((old) => ({ ...old, [r.id]: e.target.value }))} disabled={busy} /></label>
            <label className="text-xs">Expiry<Input type="date" value={expiryDates[r.id] ?? ''} onChange={(e) => setExpiryDates((old) => ({ ...old, [r.id]: e.target.value }))} disabled={busy} /></label>
          </div>}</td>}
        </tr>)}</tbody>
      </table></div>
      {!results.length && eligible.length > 0 && <>
        <label className="block text-sm">{withNote ? 'Reason' : 'Note'}<Input value={note} maxLength={1000} onChange={(e) => setNote(e.target.value)} disabled={busy} /></label>
        <Button disabled={busy || !outputReady || (withNote && !note.trim())} onClick={() => void run(async () => {
          const completed: BatchResult[] = []
          for (let i = 0, index = 0; i < eligible.length; i += 500, index++) {
            const request = requests.current[index] ??= crypto.randomUUID()
            const items = eligible.slice(i, i + 500).map((r) => ({
              id: r.id, version: r.version, actual: action === 'COMPLETE' ? { ...Object.fromEntries(Object.entries(actual[r.id] ?? {}).map(([key, v]) => [key, Number(v)])),
                batch_number: batchNumbers[r.id] || null, expiry_date: expiryDates[r.id] || null } : null,
            }))
            completed.push(...await planningRpc<BatchResult[]>('production_batch_apply', { p_items: items, p_action: action, p_note: note || null, p_request: request }))
          }
          setResults(completed); onApplied()
        })}>Confirm {eligible.length} orders</Button>
      </>}
      {results.length > 0 && <ul aria-label="Bulk operation results" className="text-sm">
        {results.map((r) => <li key={r.id}>{preview.find((p) => p.id === r.id)?.number ?? r.id} · {r.status} {r.reason}</li>)}
      </ul>}
    </CardContent></Card>}
  </div>
}
