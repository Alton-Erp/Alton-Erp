import { ArrowLeft } from 'lucide-react'
import { useCallback } from 'react'
import { Link, useSearchParams } from 'react-router-dom'

import { PageHeader } from '@/components/common/page-header'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { FulfilmentDashboard } from '@/features/sales/fulfilment/fulfilment-dashboard'
import type { PlanningPriority } from '@/features/sales/fulfilment/fulfilment-model'

const PRIORITIES: PlanningPriority[] = ['EXPIRY', 'DELIVERY', 'ORDER_DATE', 'MANUAL']
// Ids are checked by the server (same company, at most 100); here only safe characters are kept.
const SAFE_ID = /^[A-Za-z0-9-]{1,64}$/

/** /sales/fulfilment?orders=a,b,c — consolidated fulfilment and planning of several sales orders (reporting only). */
export default function SalesFulfilmentPage() {
  const [params, setParams] = useSearchParams()
  const ids = [...new Set((params.get('orders') ?? '').split(',').map((x) => x.trim()).filter((x) => SAFE_ID.test(x)))]
  const raw = params.get('priority') as PlanningPriority | null
  const priority: PlanningPriority = raw && PRIORITIES.includes(raw) ? raw : 'EXPIRY'
  const manual = (params.get('manual') ?? '').split(',').filter((x) => SAFE_ID.test(x))
  const update = useCallback((next: Record<string, string | null>) => setParams((prev) => {
    const n = new URLSearchParams(prev)
    for (const [k, v] of Object.entries(next)) { if (v) n.set(k, v); else n.delete(k) }
    return n
  }, { replace: true }), [setParams])
  const crumbs = [{ label: 'Sales & Fulfilment' }, { label: 'Sales Orders', to: '/sales/orders' }, { label: 'Consolidated fulfilment' }]
  return (
    <>
      <PageHeader title="Consolidated fulfilment" description="Several sales orders planned together. A reporting and planning view only: no order, PO, reservation or production order is changed."
        breadcrumbs={crumbs} actions={<Button variant="outline" asChild><Link to="/sales/orders"><ArrowLeft /> All orders</Link></Button>} />
      {ids.length === 0
        ? <Card><CardContent className="p-6 text-sm text-muted-foreground">No sales orders selected. Open a sales order and use "Merge Sales Orders / POs".</CardContent></Card>
        : <FulfilmentDashboard orderIds={ids} merged priority={priority} onPriorityChange={(p) => update({ priority: p === 'EXPIRY' ? null : p })}
            manualOrder={manual.length ? manual : ids} onManualOrderChange={(m) => update({ manual: m.join(',') })} />}
    </>
  )
}
