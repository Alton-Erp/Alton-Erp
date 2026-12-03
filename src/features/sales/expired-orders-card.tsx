// Order Cancellation screen: sales orders cancelled automatically after their expiry date, expired orders that need review
// (picking / packing in progress, invoiced but not dispatched) and the state of the server-side expiry check.
import { CalendarClock } from 'lucide-react'
import { Link } from 'react-router-dom'

import { StatusBadge } from '@/components/common/status-badge'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { formatQty } from '@/features/inventory/inventory-model'
import { useAsync } from '@/hooks/use-async'
import { describeDataError } from '@/lib/errors'
import { formatDate, formatDateTime } from '@/lib/format'
import { fetchExpiryOverview, type ExpiryOverview } from '@/services/sales'

const KIND: Record<ExpiryOverview['orders'][number]['kind'], { label: string; tone: 'info' | 'danger' | 'warning' }> = {
  AUTO_CANCELLED: { label: 'Auto cancelled', tone: 'info' },
  REVIEW: { label: 'Expired – requires review', tone: 'danger' },
  PENDING: { label: 'Expired', tone: 'warning' },
}

export function ExpiredOrdersCard({ refresh }: { refresh: number }) {
  const data = useAsync(() => fetchExpiryOverview(), [refresh])
  const o = data.data
  const s = o?.scheduler
  return (
    <Card className="mt-6" data-testid="so-expired-orders">
      <CardHeader>
        <div>
          <CardTitle className="flex items-center gap-2"><CalendarClock className="size-4" /> Expired sales orders</CardTitle>
          <CardDescription>
            Orders with an expiry date are checked every 15 minutes on the server. From the day after the expiry date (India time) their outstanding
            quantity is cancelled automatically through the same cancellation as above, by System, with the reason "Sales Order Expired – Automatically
            Cancelled by System". Orders with picking / packing in progress or invoiced quantities are not cancelled: they are listed here for review.
          </CardDescription>
        </div>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        {data.error && <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-red-800">{describeDataError(data.error)}</p>}
        {s && (
          <p className="text-xs text-muted-foreground" data-testid="so-expiry-scheduler">
            {s.scheduled ? `Automatic check: ${s.job?.active === false ? 'paused' : 'every 15 minutes'}.` : s.available ? 'Automatic check: not scheduled.' : 'Automatic check: not available on this database (pg_cron).'}
            {s.last_run && ` Last run ${formatDateTime(s.last_run.started_at)}: ${s.last_run.cancelled} cancelled, ${s.last_run.review} need review${s.last_run.failed ? `, ${s.last_run.failed} failed (retried next run)` : ''}.`}
          </p>
        )}
        {data.loading && !o ? <p className="text-muted-foreground">Loading…</p> : !o?.orders.length ? (
          <p className="text-muted-foreground">No expired orders.</p>
        ) : (
          <table className="w-full text-sm">
            <thead className="text-xs text-muted-foreground">
              <tr><th className="pb-1 text-left">Order</th><th className="pb-1 text-left">Customer</th><th className="pb-1 text-left">Expiry date</th><th className="pb-1 text-left">State</th>
                <th className="pb-1 text-right">Cancelled qty</th><th className="pb-1 text-right">Outstanding</th><th className="pb-1 text-left">Details</th></tr>
            </thead>
            <tbody>
              {o.orders.map((r) => (
                <tr key={r.id} className="border-t align-top" data-testid="so-expired-row">
                  <td className="py-1.5"><Link className="font-medium text-primary hover:underline" to={`/sales/orders/${r.id}`}>{r.sales_order_number}</Link>
                    <span className="block text-xs text-muted-foreground">{formatDate(r.order_date)}</span></td>
                  <td className="py-1.5">{r.customer_name}</td>
                  <td className="py-1.5 tabular-nums">{formatDate(r.expiry_date)}</td>
                  <td className="py-1.5"><StatusBadge label={KIND[r.kind].label} tone={KIND[r.kind].tone} /></td>
                  <td className="py-1.5 text-right tabular-nums">{formatQty(r.cancelled_quantity)}</td>
                  <td className="py-1.5 text-right tabular-nums">{formatQty(r.outstanding)}</td>
                  <td className="py-1.5 text-xs">
                    {r.kind === 'AUTO_CANCELLED' && r.cancelled_at && <>Cancelled {formatDateTime(r.cancelled_at)} by System</>}
                    {r.review_reason && <span className="text-red-800">{r.review_reason}</span>}
                    {r.last_error && <span className="block text-amber-800">Last attempt failed: {r.last_error}</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </CardContent>
    </Card>
  )
}
