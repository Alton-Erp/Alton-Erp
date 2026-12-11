import { useState } from 'react'
import { Link } from 'react-router-dom'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { PageHeader } from '@/components/common/page-header'
import { parseWorkbookCells, type RawCell } from '@/features/products/spreadsheet'
import { DEFAULT_DATE_FORMATS, PO_FIELDS, detectPoColumns, groupPoRows, type ColumnMap, type DateFormat, type ImportGroup, type PoField, type OutstandingDecision, type VerificationMethod } from '@/features/sales/multi-po-import'
import { istToday } from '@/features/sales/so-expiry-model'
import { useAsync } from '@/hooks/use-async'
import { usePermissions } from '@/auth/use-permissions'
import { describeDataError } from '@/lib/errors'
import { fetchCustomers } from '@/services/customer-po'
import { planningRpc, previewMultiPo, type PoApplied, type PoPreview } from '@/services/multi-po'
import { requireSupabase } from '@/lib/supabase'

type Profile = { mapping: ColumnMap; formats: Record<keyof typeof DEFAULT_DATE_FORMATS, DateFormat>; headerRow: number }
type Review = { group: ImportGroup; preview?: PoPreview; error?: string; selected: boolean; request: string }
type QuantityReviewInput = { decision: OutstandingDecision | ''; quantity: string; reason: string; verificationMethod: VerificationMethod | ''; evidenceReference: string }
type CancellationReview = { scope: { reductions: { line_id: string; sku: string; quantity: number }[] }; approval: string | null; scope_fingerprint?: string }
type ProductReviewInput = { product_id: string; reason: string }
const emptyQuantityReview: QuantityReviewInput = { decision: '', quantity: '', reason: '', verificationMethod: '', evidenceReference: '' }
const control = 'w-full rounded-md border bg-background px-3 py-2 text-sm'
const fields = Object.keys(PO_FIELDS) as PoField[]

export default function MultiPoImportPage() {
  const { has } = usePermissions()
  const customers = useAsync(() => fetchCustomers(false), [])
  const warehouses = useAsync(async () => {
    const { data, error } = await requireSupabase().from('warehouses').select('id,warehouse_name').eq('status', 'ACTIVE')
    if (error) throw error
    return data
  }, [])
  const [customer, setCustomer] = useState('')
  const [warehouse, setWarehouse] = useState('')
  const [destinationMap, setDestinationMap] = useState<Record<string, string>>({})
  const [orderDate, setOrderDate] = useState(istToday())
  const [expiry, setExpiry] = useState('')
  const [name, setName] = useState('')
  const [fileScope, setFileScope] = useState({ session: '', fingerprint: '' })
  const [cancellation, setCancellation] = useState<Record<string, CancellationReview>>({})
  const [cells, setCells] = useState<RawCell[][]>([])
  const [headerRow, setHeaderRow] = useState(0)
  const [mapping, setMapping] = useState<ColumnMap>({})
  const [formats, setFormats] = useState<Profile['formats']>(DEFAULT_DATE_FORMATS)
  const [review, setReview] = useState<Review[]>([])
  const [quantityReviews, setQuantityReviews] = useState<Record<number, QuantityReviewInput>>({})
  const [productReviews, setProductReviews] = useState<Record<number, ProductReviewInput>>({})
  const [results, setResults] = useState<Record<string, PoApplied | string>>({})
  const [reason, setReason] = useState('')
  const [reductions, setReductions] = useState(false)
  const [authoritative, setAuthoritative] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [status, setStatus] = useState('')
  const groups = groupPoRows(cells, headerRow, mapping, formats).map((group) => ({ ...group, rows: group.rows.map((row) => {
    const review = quantityReviews[row.row_number]
    const identity = productReviews[row.row_number]
    return {
      ...row,
      outstanding_review: row.outstanding === null && review?.decision ? {
        decision: review.decision, quantity: review.quantity.trim() ? Number(review.quantity) : null, reason: review.reason,
        verification_method: review.verificationMethod || undefined, evidence_reference: review.evidenceReference.trim() || undefined,
      } : undefined,
      identity_review: identity?.product_id ? identity : undefined,
    }
  }) }))
  const unresolved = groups.flatMap((g) => g.rows.filter((r) => r.outstanding === null))
  const destinations = [...new Set(groups.flatMap((g) => g.rows.map((r) => r.destination ?? '')))].sort()
  const selected = review.filter((r) => r.selected && r.preview && !r.preview.blocked)
  const mustReviewReduction = selected.some((r) => r.preview!.rows.some((line) => line.ordered !== null && line.effective_quantity !== null && line.effective_quantity < line.ordered - (line.cancelled ?? 0)))

  const invalidateCancellation = () => { setCancellation({}); setReductions(false); setAuthoritative(false); setReason('') }
  const resetReview = () => { invalidateCancellation(); setReview([]); setResults({}); setStatus('') }
  const resetSourceReview = () => { setQuantityReviews({}); setProductReviews({}); resetReview() }
  const changeQuantityReview = (row: number, update: Partial<QuantityReviewInput>) => {
    setQuantityReviews((old) => ({ ...old, [row]: { ...(old[row] ?? emptyQuantityReview), ...update } }))
    resetReview()
  }
  const changeProductReview = (row: number, update: Partial<ProductReviewInput>, po: string) => {
    invalidateCancellation()
    setProductReviews((old) => ({ ...old, [row]: { ...(old[row] ?? { product_id: '', reason: '' }), ...update } }))
    setReview((old) => old.map((entry) => entry.group.po === po ? { ...entry, selected: false,
      preview: entry.preview && { ...entry.preview, blocked: true } } : entry))
  }
  const run = async (operation: () => Promise<void>) => {
    setBusy(true); setError(null)
    try { await operation() } catch (e) { setError(describeDataError(e)) } finally { setBusy(false) }
  }
  const upload = (file: File) => void run(async () => {
    resetSourceReview()
    if (!/\.(xlsx?|csv)$/i.test(file.name) || file.size > 10_000_000) throw new Error('Choose an Excel or CSV file up to 10 MB.')
    const bytes = await file.arrayBuffer()
    const hash = await crypto.subtle.digest('SHA-256', bytes)
    setFileScope({ session: crypto.randomUUID(), fingerprint: Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('') })
    const workbook = await parseWorkbookCells(bytes, { csv: /\.csv$/i.test(file.name) })
    const rows = workbook.cells(workbook.sheetNames[0])
    const index = rows.slice(0, 30).findIndex((row) => { const found = detectPoColumns(row); return found.po !== undefined && found.accepted !== undefined })
    const header = Math.max(0, index)
    setCells(rows); setName(file.name); setHeaderRow(header); setMapping(detectPoColumns(rows[header] ?? []))
  })
  const preview = () => void run(async () => {
    resetReview()
    if (!customer || mapping.po === undefined || mapping.accepted === undefined || !groups.length) throw new Error('Select a customer and map PO and Accepted quantity.')
    if (groups.length > 200) throw new Error('Review up to 200 POs per upload.')
    if (unresolved.some((row) => {
      const review = quantityReviews[row.row_number]
      return (review?.decision === 'ZERO' || review?.decision === 'VERIFY') &&
        (!review.verificationMethod || review.evidenceReference.trim().length < 3 || review.reason.trim().length < 3 ||
          (review.decision === 'VERIFY' && !(Number(review.quantity) > 0)))
    })) throw new Error('Enter a verification method, customer evidence reference, reason and valid quantity for every verified decision.')
    const entries: Review[] = []
    for (const group of groups) {
      const request = crypto.randomUUID()
      if (group.errors.length) { entries.push({ group, selected: false, request }); continue }
      try {
        const outcome = await previewMultiPo(customer, group.po, group.rows)
        entries.push({ group, preview: outcome, selected: !outcome.blocked && !outcome.identical, request })
      } catch (e) { entries.push({ group, error: describeDataError(e), selected: false, request }) }
    }
    setReview(entries)
  })
  const requestFor = (entry: Review) => ({
    p_customer: customer, p_po: entry.group.po, p_rows: entry.group.rows,
    p_header: {
      warehouse_id: warehouse || entry.preview?.warehouse_id, order_date: orderDate, expiry_date: expiry || null,
      source_name: name, source_headers: cells[headerRow]?.map((cell) => cell.text), column_map: mapping, date_formats: formats,
      destination_mapping: destinationMap, import_session: fileScope.session, source_file_sha256: fileScope.fingerprint,
      selected_pos: selected.map((item) => item.group.po).sort(),
    },
    p_revision: entry.preview!.revision, p_fingerprint: entry.preview!.fingerprint,
    p_cancel_missing: authoritative, p_reason: reason.trim() || null,
  })
  const reviewCancellation = (confirm: boolean) => void run(async () => {
    const responses: Record<string, CancellationReview> = {}
    for (const entry of selected.filter((item) => item.preview?.sales_order_id && typeof results[item.group.po] !== 'object')) {
      const prior = cancellation[entry.group.po]
      if (confirm && (!prior || !prior.scope.reductions.length)) continue
      responses[entry.group.po] = await planningRpc<CancellationReview>('sales_multi_po_review_cancellation', {
        ...requestFor(entry), p_expected_reductions: confirm ? { reductions: prior.scope.reductions, scope_fingerprint: prior.scope_fingerprint } : null,
      })
    }
    setCancellation((old) => confirm ? { ...old, ...responses } : responses)
  })
  const needed = selected.filter((entry) => entry.preview!.rows.some((line) =>
    line.ordered !== null && line.effective_quantity !== null && line.effective_quantity < line.ordered - (line.cancelled ?? 0))
    || (authoritative && entry.preview!.missing.some((line) => line.line_id && (line.ordered ?? 0) > (line.cancelled ?? 0) + (line.dispatched ?? 0))))
  const cancellationReady = needed.every((entry) => typeof results[entry.group.po] === 'object' || cancellation[entry.group.po]?.approval)
  const commit = () => void run(async () => {
    for (const entry of selected) {
      const before = results[entry.group.po]
      if (before && typeof before !== 'string') continue
      const plan = entry.preview!
      const defaultWarehouse = warehouse || plan.warehouse_id
      const mapped = new Set(entry.group.rows.map((r) => destinationMap[r.destination ?? ''] || defaultWarehouse))
      const poDestinations = [...new Set(entry.group.rows.map((row) => row.destination).filter((value): value is string => Boolean(value)))]
      if (plan.rows.some((line) => line.destination_changed && !destinationMap[line.source.destination ?? ''])
        || (poDestinations.length > 1 && poDestinations.some((destination) => !destinationMap[destination]))
        || !defaultWarehouse || mapped.size !== 1 || !mapped.has(defaultWarehouse)
        || (plan.sales_order_id && plan.warehouse_id !== defaultWarehouse)) {
        setResults((old) => ({ ...old, [entry.group.po]: 'Warehouse review required. Choose one compatible fulfilment warehouse and explicitly map new or changed customer destinations and each destination on a multi-address PO.' }))
        continue
      }
      try {
        const result = await planningRpc<PoApplied>('sales_multi_po_apply', {
          ...requestFor(entry),
          p_header: { ...requestFor(entry).p_header, cancellation_approval: cancellation[entry.group.po]?.approval ?? null },
          p_allow_reductions: reductions, p_request: entry.request,
        })
        setResults((old) => ({ ...old, [entry.group.po]: result }))
      } catch (e) {
        setResults((old) => ({ ...old, [entry.group.po]: describeDataError(e) }))
      }
    }
  })

  return <>
    <PageHeader title="Import multiple customer POs" breadcrumbs={[{ label: 'Sales Orders', to: '/sales/orders' }, { label: 'Import multiple POs' }]} />
    <div className="space-y-4">
      {(error || customers.error || warehouses.error) && <p role="alert" className="text-sm text-shortage">{error ?? describeDataError(customers.error ?? warehouses.error)}</p>}
      {status && <p role="status" className="text-sm">{status}</p>}
      <Card><CardContent className="grid gap-4 pt-5 sm:grid-cols-2 lg:grid-cols-3">
        <label className="space-y-1 text-sm">Customer account
          <select className={control} value={customer} onChange={(e) => { setCustomer(e.target.value); resetSourceReview() }} disabled={busy}>
            <option value="">Choose customer</option>{customers.data?.map((c) => <option key={c.id} value={c.id}>{c.customer_name}</option>)}
          </select>
        </label>
        <label className="space-y-1 text-sm">Default fulfilment warehouse
          <select className={control} value={warehouse} onChange={(e) => { setWarehouse(e.target.value); invalidateCancellation() }} disabled={busy}>
            <option value="">Choose warehouse</option>{warehouses.data?.map((w) => <option key={w.id} value={w.id}>{w.warehouse_name}</option>)}
          </select>
        </label>
        <label className="space-y-1 text-sm">Excel or CSV file<Input type="file" accept=".xls,.xlsx,.csv" disabled={busy} onChange={(e) => { const file = e.target.files?.[0]; if (file) upload(file) }} /></label>
        <label className="text-sm">Order date<Input type="date" value={orderDate} onChange={(e) => { setOrderDate(e.target.value); invalidateCancellation() }} disabled={busy} /></label>
        <label className="text-sm">ERP expiry date<Input type="date" value={expiry} onChange={(e) => { setExpiry(e.target.value); invalidateCancellation() }} disabled={busy} /></label>
        {destinations.map((destination) => <label key={destination} className="space-y-1 text-sm">{destination || 'No customer ship-to supplied'}
          <select className={control} value={destinationMap[destination] ?? ''} onChange={(e) => { setDestinationMap((old) => ({ ...old, [destination]: e.target.value })); invalidateCancellation() }} disabled={busy}>
            <option value="">Use default warehouse</option>{warehouses.data?.map((w) => <option key={w.id} value={w.id}>{w.warehouse_name}</option>)}
          </select>
        </label>)}
      </CardContent></Card>
      {cells.length > 0 && <Card><CardContent className="space-y-4 pt-5">
        <div className="flex flex-wrap items-end gap-3">
          <label className="w-28 text-sm">Header row<Input type="number" min={1} max={Math.min(30, cells.length)} value={headerRow + 1}
            onChange={(e) => { const next = Math.min(29, Math.max(0, Number(e.target.value) - 1)); setHeaderRow(next); setMapping(detectPoColumns(cells[next] ?? [])); resetSourceReview() }} disabled={busy} /></label>
          <Button variant="outline" disabled={!customer || busy} onClick={() => void run(async () => {
            const saved = await planningRpc<Profile | null>('sales_multi_po_profile', { p_customer: customer })
            if (!saved) { setStatus('This customer has no saved mapping.'); return }
            setMapping(saved.mapping); setHeaderRow(saved.headerRow); setFormats(saved.formats); resetSourceReview()
            setStatus('Customer mapping loaded.')
          })}>Load customer mapping</Button>
          <Button variant="outline" disabled={!customer || busy} onClick={() => void run(async () => {
            await planningRpc('sales_multi_po_profile', { p_customer: customer, p_profile: { mapping, headerRow, formats } })
            setStatus('Customer mapping saved.')
          })}>Save customer mapping</Button>
        </div>
        <details open={mapping.po === undefined || mapping.accepted === undefined}>
          <summary className="cursor-pointer text-sm font-medium">Column mapping and date formats</summary>
          <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {fields.map((f) => <label key={f} className="text-sm">{PO_FIELDS[f][0]}
              <select className={control} value={mapping[f] ?? ''} disabled={busy} onChange={(e) => {
                const value = e.target.value
                setMapping((old) => ({ ...old, [f]: value === '' ? undefined : Number(value) })); resetSourceReview()
              }}><option value="">Unmapped</option>{(cells[headerRow] ?? []).map((c, i) => <option key={i} value={i}>{i + 1} · {c.text || 'Unnamed'}</option>)}</select>
            </label>)}
            {(Object.keys(formats) as (keyof typeof formats)[]).map((f) => <label key={f} className="text-sm">{PO_FIELDS[f][0]} format
              <select className={control} value={formats[f]} disabled={busy} onChange={(e) => { setFormats((old) => ({ ...old, [f]: e.target.value as DateFormat })); resetSourceReview() }}>
                <option value="DMY">Day / month / year</option><option value="MDY">Month / day / year</option><option value="ISO">ISO only</option>
              </select>
            </label>)}
          </div>
        </details>
        <p className="text-sm">{groups.filter((g) => g.po).length} detected POs · {groups.reduce((sum, g) => sum + g.rows.length, 0)} source lines</p>
        {unresolved.length > 0 && <section className="space-y-3" aria-label="Outstanding quantity review">
          <h2 className="font-medium">Outstanding quantity review · {unresolved.length} source lines</h2>
          <p className="text-sm">Deferred and excluded lines create no new demand. Existing confirmed quantities and reservations remain available for review.</p>
          {unresolved.map((r) => {
            const decision = quantityReviews[r.row_number] ?? emptyQuantityReview
            return <fieldset key={r.row_number} className="grid gap-2 rounded border p-3 sm:grid-cols-3">
              <legend className="px-1 text-sm font-medium">{r.po} · {r.sku ?? r.ean ?? 'Unmatched product'} · row {r.row_number}</legend>
              <label className="text-sm">Decision<select className={control} value={decision.decision} disabled={busy || !has('customer_po.revise')}
                onChange={(e) => changeQuantityReview(r.row_number, { decision: e.target.value as QuantityReviewInput['decision'] })}>
                <option value="">Requires review</option><option value="VERIFY">Enter verified quantity</option>
                <option value="DEFER">Defer for review</option><option value="EXCLUDE">Exclude from this import</option>
                <option value="ZERO">Confirm explicit zero</option>
              </select></label>
              {decision.decision === 'VERIFY' && <label className="text-sm">Verified outstanding<Input type="number" min="0.001" step="0.001"
                value={decision.quantity} disabled={busy} onChange={(e) => changeQuantityReview(r.row_number, { quantity: e.target.value })} /></label>}
              {(decision.decision === 'VERIFY' || decision.decision === 'ZERO') && <>
                <label className="text-sm">Verification method<select className={control} value={decision.verificationMethod} disabled={busy}
                  onChange={(e) => changeQuantityReview(r.row_number, { verificationMethod: e.target.value as QuantityReviewInput['verificationMethod'] })}>
                  <option value="">Choose method</option><option value="CUSTOMER_CONFIRMATION">Customer confirmation</option>
                  <option value="AMENDED_CUSTOMER_PO">Amended customer PO</option><option value="VERIFIED_CUSTOMER_PORTAL">Verified customer portal</option>
                </select></label>
                <label className="text-sm">Customer evidence reference<Input maxLength={250} value={decision.evidenceReference} disabled={busy}
                  onChange={(e) => changeQuantityReview(r.row_number, { evidenceReference: e.target.value })} /></label>
              </>}
              {decision.decision && <label className="text-sm">Review reason<Input maxLength={500} value={decision.reason} disabled={busy}
                onChange={(e) => changeQuantityReview(r.row_number, { reason: e.target.value })} /></label>}
            </fieldset>
          })}
        </section>}
        <Button onClick={preview} disabled={busy || !customer}>{busy ? 'Working…' : 'Match products and compare orders'}</Button>
      </CardContent></Card>}
      {review.length > 0 && <Card><CardContent className="space-y-4 pt-5">
        <h2 className="font-medium">Select POs and review revisions</h2>
        {review.map((entry, i) => {
          const result = results[entry.group.po]
          return <div key={entry.group.po || i} className="rounded border p-3">
            <label className="flex items-center gap-2 text-sm font-medium">
              <input type="checkbox" checked={entry.selected} disabled={busy || !entry.preview || entry.preview.blocked || Boolean(result && typeof result !== 'string')}
                onChange={(e) => { setReview((old) => old.map((r, idx) => idx === i ? { ...r, selected: e.target.checked } : r)); invalidateCancellation() }} />
              {entry.group.po || 'Missing PO'} · {entry.group.rows.length} lines · {entry.preview?.identical ? 'Already imported' : entry.preview?.sales_order_id ? `Existing order, revision ${entry.preview.revision}` : 'New order'}
            </label>
            <p className="mt-1 text-sm">{entry.group.rows.reduce((sum, row) => sum + (row.accepted ?? 0), 0)} accepted · {entry.group.rows.reduce((sum, row) => sum + (row.outstanding ?? 0), 0)} stated outstanding · {entry.group.rows.filter((r) => r.outstanding === null).length} blank source quantities</p>
            {[...entry.group.errors, ...(entry.preview?.errors ?? []), ...(entry.error ? [entry.error] : [])].map((m, j) => <p key={j} className="text-sm text-shortage">{m}</p>)}
            {entry.preview && <details className="mt-2" open={entry.preview.blocked}>
              <summary className="cursor-pointer text-sm">Compare lines and cancellation impact{entry.preview.missing.length > 0 && ` · ${entry.preview.missing.length} previously seen lines omitted`}</summary>
              <div className="overflow-x-auto"><table className="mt-2 w-full text-sm">
                <thead><tr className="text-left">{['Row', 'Product', 'Original', 'Accepted before → now', 'Outstanding before → now', 'Dispatched', 'Customer received', 'Proposed cancellation', 'FG reserved', 'Materials reserved', 'Open production', 'Review'].map((h) => <th className="p-2" key={h}>{h}</th>)}</tr></thead>
                <tbody>{entry.preview.rows.map((r) => <tr className="border-t" key={r.source.row_number}>
                  <td className="p-2">{r.source.row_number}</td><td className="p-2">{r.sku ?? r.source.sku ?? r.source.ean} {r.product_name}</td>
                  <td className="p-2">{r.ordered ?? '—'}</td><td className="p-2">{r.previous_accepted ?? '—'} → {r.source.accepted ?? '—'}</td>
                  <td className="p-2">{r.previous_outstanding ?? 'Unknown'} → {r.source.outstanding ?? 'Unknown'}{r.source.outstanding_review && ' · ' + r.source.outstanding_review.decision}{r.source.outstanding === null && r.outstanding_quantity !== null && ' · reviewed ' + r.outstanding_quantity}</td><td className="p-2">{r.dispatched ?? 0}</td>
                  <td className="p-2">{r.source.received ?? 'Unknown'}</td><td className="p-2">{r.source.outstanding_review?.decision === 'EXCLUDE' ? 'Prior demand kept' : r.effective_quantity === null ? 'Held' : Math.max(0, (r.ordered ?? 0) - (r.cancelled ?? 0) - r.effective_quantity)}</td>
                  <td className="p-2">{r.finished_reserved}</td><td className="p-2">{r.materials_reserved}</td><td className="p-2">{r.open_production}</td>
                  <td className="p-2"><span className="text-shortage">{r.errors.join(' ')}</span>
                    {(r.errors.some((m) => m.includes('SKU/EAN') || m.includes('Product resolution')) || productReviews[r.source.row_number])
                      && has('customer_po.match') && r.mapping_candidates?.length > 0 && <div className="mt-2 grid min-w-60 gap-1">
                      <p className="text-xs">Customer EAN {r.source.ean ?? 'Unknown'} · PO {entry.group.po} · {r.source.outstanding ?? 'Unknown'} outstanding</p>
                      <label className="text-xs">Verified Product Master record<select className={control} disabled={busy}
                        value={productReviews[r.source.row_number]?.product_id ?? ''}
                        onChange={(e) => changeProductReview(r.source.row_number, { product_id: e.target.value }, entry.group.po)}>
                        <option value="">Choose resolution</option>
                        {r.mapping_candidates.map((p) => <option key={p.id} value={p.id}>
                          {p.sku} · {p.ean ?? 'No EAN'} · {p.product_name} · {p.collection ?? 'No collection'} · {p.category} · {p.id}
                        </option>)}
                      </select></label>
                      <label className="text-xs">Resolution reason<Input maxLength={500} value={productReviews[r.source.row_number]?.reason ?? ''} disabled={busy}
                        onChange={(e) => changeProductReview(r.source.row_number, { reason: e.target.value }, entry.group.po)} /></label>
                    </div>}
                  </td>
                </tr>)}</tbody>
              </table></div>
            </details>}
            {typeof result === 'string' ? <p role="alert" className="text-sm text-shortage">{result}</p> : result && result.sales_order_id ? <Link className="text-sm underline" to={`/sales/orders/${result.sales_order_id}`}>{result.status} · revision {result.revision} · View order{result.deferred_rows ? " · " + result.deferred_rows + " deferred" : ""}{result.excluded_rows ? " · " + result.excluded_rows + " excluded" : ""}</Link> : result && <p className="text-sm">Review saved · {result.deferred_rows ?? 0} deferred · {result.excluded_rows ?? 0} excluded</p>}
          </div>
        })}
        {has('sales_orders.cancel') && <>
          <label className="flex gap-2 text-sm"><input type="checkbox" checked={reductions} onChange={(e) => { setReductions(e.target.checked); setCancellation({}); if (!e.target.checked) setAuthoritative(false) }} disabled={busy} />Approve demand reductions as cancellations</label>
          <label className="flex gap-2 text-sm"><input type="checkbox" checked={authoritative} onChange={(e) => { setAuthoritative(e.target.checked); setCancellation({}) }} disabled={busy || !reductions} />Confirm this is a complete authoritative snapshot and cancel eligible omitted lines</label>
          {reductions && <label className="block text-sm">Cancellation reason<Input maxLength={500} value={reason} onChange={(e) => { setReason(e.target.value); setCancellation({}) }} disabled={busy} /></label>}
          {reductions && <div className="space-y-2">
            <Button variant="outline" disabled={busy || reason.trim().length < 3 || !selected.length} onClick={() => reviewCancellation(false)}>Review cancellation quantities</Button>
            {Object.entries(cancellation).map(([po, entry]) => <div key={po} className="text-sm">
              {po}{entry.scope.reductions.map((row) => <span key={row.line_id} className="ml-2">{row.sku} · {row.quantity}</span>)}
              {entry.approval && ' · Approved for this revision'}
            </div>)}
            {Object.values(cancellation).some((entry) => !entry.approval && entry.scope.reductions.length > 0) &&
              <Button variant="outline" disabled={busy} onClick={() => reviewCancellation(true)}>Authorize reviewed cancellations</Button>}
          </div>}
        </>}
        <Button disabled={busy || !selected.length || (mustReviewReduction && !reductions) || !cancellationReady || (reductions && reason.trim().length < 3)} onClick={commit}>Confirm and import {selected.length} selected POs</Button>
      </CardContent></Card>}
    </div>
  </>
}
