import { useState } from 'react'
import { Link } from 'react-router-dom'
import { Button } from '@/components/ui/button'
import { describeDataError } from '@/lib/errors'
import { formatDateTime } from '@/lib/format'
import { useAsync } from '@/hooks/use-async'
import { planningRpc } from '@/services/multi-po'

interface PendingCase {
  id: string
  sales_order_id: string
  sales_order_number: string
  customer_po_number: string | null
  customer_name_snapshot: string
  source: string
  created_at: string
  sku: string | null
}

function Cases() {
  const [page, setPage] = useState(0)
  const cases = useAsync(() => planningRpc<PendingCase[]>('sales_production_review_queue', { p_limit: 25, p_offset: page * 25 }), [page])
  if (cases.loading) return <p role="status" className="text-sm">Loading pending cases…</p>
  if (cases.error) return <p role="alert" className="text-sm text-shortage">{describeDataError(cases.error)}</p>
  return <>
    <ul className="divide-y">{cases.data?.map((row) => <li className="py-2 text-sm" key={row.id}>
      <Link to={`/sales/orders/${row.sales_order_id}#production-impact`} className="underline">{row.sales_order_number}</Link>
      {' · '}{row.customer_name_snapshot}{row.customer_po_number && ` · ${row.customer_po_number}`}{row.sku && ` · ${row.sku}`}
      {' · '}{row.source.replaceAll('_',' ').toLowerCase()} · {formatDateTime(row.created_at)}
    </li>)}</ul>
    {!cases.data?.length && <p className="text-sm">No pending cancellation reviews on this page.</p>}
    <div className="mt-2 flex gap-2">
      <Button variant="outline" size="sm" disabled={!page} onClick={() => setPage((p) => p - 1)}>Previous</Button>
      <Button variant="outline" size="sm" disabled={(cases.data?.length ?? 0) < 25} onClick={() => setPage((p) => p + 1)}>Next</Button>
    </div>
  </>
}

export function CancellationReviewQueue() {
  const [shown, setShown] = useState(false)
  return <details className="rounded-lg border p-3" onToggle={(e) => setShown(e.currentTarget.open)}>
    <summary className="cursor-pointer text-sm font-medium">Pending production and reservation reviews</summary>
    <div className="pt-2">{shown && <Cases />}</div>
  </details>
}
