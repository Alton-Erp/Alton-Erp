import { BookOpen, Download, RefreshCw } from 'lucide-react'
import { useState } from 'react'

import type { PermissionCode } from '@/auth/permissions'
import { usePermissions } from '@/auth/use-permissions'
import { DataTable, type DataTableColumn } from '@/components/common/data-table'
import { EmptyState } from '@/components/common/empty-state'
import { ErrorState } from '@/components/common/error-state'
import { LoadingState } from '@/components/common/loading-state'
import { PageHeader } from '@/components/common/page-header'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import type { CellValue } from '@/features/products/spreadsheet'
import { useAsync } from '@/hooks/use-async'
import { useDebouncedValue } from '@/hooks/use-debounced-value'
import { requireSupabase } from '@/lib/supabase'
import type { Database, Json } from '@/types/database'

const FINANCIAL = 'tally_financial.read'
const BANKING = 'tally_banking.read'
const INVENTORY = 'tally_inventory.read'
const VIEWS = [
  ['dashboard', 'Financial dashboard', FINANCIAL],
  ['ledgers', 'Ledgers and accounting masters', FINANCIAL],
  ['sales_purchases', 'Sales and purchase vouchers', FINANCIAL],
  ['sales_register', 'Sales Register', FINANCIAL],
  ['purchase_register', 'Purchase Register', FINANCIAL],
  ['day_book', 'Day Book', FINANCIAL],
  ['bills_receivable', 'Receivables and ageing', FINANCIAL],
  ['bills_payable', 'Payables and ageing', FINANCIAL],
  ['bank_cash', 'Bank and cash', BANKING],
  ['expenses', 'Expenses', FINANCIAL],
  ['tax', 'GST and TDS', 'tally_tax.read'],
  ['stock', 'Stock and godown balances', INVENTORY],
  ['stock_summary', 'Stock Summary', INVENTORY],
  ['trial_balance', 'Trial Balance', FINANCIAL],
  ['profit_loss', 'Profit and Loss', FINANCIAL],
  ['balance_sheet', 'Balance Sheet', FINANCIAL],
  ['cash_flow', 'Cash Flow', BANKING],
  ['monitor', 'Synchronization monitor', 'tally_sync.manage'],
] as const satisfies readonly (readonly [string, string, PermissionCode])[]

type View = (typeof VIEWS)[number][0]
type Row = { id: string; name: string; category: string | null; record_date?: string | null; details: Record<string, Json> }
type Scope = {
  scope: string; updated_at: string | null; recovery: boolean; checkpoint?: string | null; pending?: number | null
  audit?: { at: string; matched: boolean } | null
}
type Browse = {
  rows: Row[]; total: number; revision: string; status: 'verified' | 'unreconciled' | 'available' | 'unavailable'
  scopes?: Scope[]; qualification?: { reason?: string; period_basis?: 'period' | 'as_of'; as_of?: string | null }
  financial?: Record<string, boolean>
  highlights?: { name: string; amount: string }[]
  published_at?: string
}
type BrowseArgs = Database['public']['Functions']['tally_v2_browse']['Args']

const PAGE = 50
const EXPORT_PAGE = 500
const VOUCHER_VIEWS: readonly View[] = ['day_book', 'sales_purchases', 'bank_cash', 'expenses', 'tax']
const RAW_FLAGS = new Set(['party', 'cancelled', 'optional', 'detail_available'])

const label = (key: string) => key.replaceAll('_', ' ').replace(/^./, (letter) => letter.toUpperCase())

function isScalar(value: Json): value is null | string | number | boolean {
  return value === null || typeof value !== 'object'
}

function formatValue(value: Json | undefined) {
  if (value === null || value === undefined || value === '') return 'Unavailable'
  if (typeof value === 'boolean') return value ? 'Yes' : 'No'
  return String(value)
}

async function browse(args: BrowseArgs): Promise<Browse | { changed: true }> {
  const { data, error } = await requireSupabase().rpc('tally_v2_browse', args)
  if (error) throw new Error('Tally data could not be loaded for this view.')
  return data as Browse | { changed: true }
}

function fiscalYear() {
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Kolkata' }).format(new Date())
  const year = Number(today.slice(0, 4)) - Number(today.slice(5, 7) < '04')
  return { today, year }
}

function displayColumns(view: View, rows: Row[]): DataTableColumn<Row>[] {
  const columns: DataTableColumn<Row>[] = [
    { id: 'name', header: view === 'monitor' || view === 'dashboard' ? 'Month' : 'Name or reference', cell: (row) => row.name },
    { id: 'category', header: 'Category', cell: (row) => row.category ?? '—' },
  ]
  if (rows.some((row) => row.record_date)) {
    columns.push({ id: 'date', header: 'Date', cell: (row) => row.record_date ?? '—' })
  }
  if (VOUCHER_VIEWS.includes(view)) {
    columns.push(
      { id: 'party', header: 'Party', cell: (row) => formatValue(row.details.party) },
      { id: 'status', header: 'Status', cell: (row) => row.details.cancelled ? 'Cancelled'
        : row.details.optional ? 'Optional' : row.details.cancelled === false && row.details.optional === false ? 'Regular' : 'Unavailable' },
    )
    if (['bank_cash', 'expenses', 'tax'].includes(view)) {
      columns.push({ id: 'amount', header: 'Signed ledger movement', cell: (row) => formatValue(row.details.signed_movement) })
    }
  } else {
    const fields = [...new Set(rows.flatMap((row) => Object.entries(row.details)
      .filter(([key, value]) => key !== 'guid' && isScalar(value)).map(([key]) => key)))].slice(0, 8)
    for (const key of fields) columns.push({ id: key, header: label(key), cell: (row) => formatValue(row.details[key]) })
  }
  return columns
}

export function TallyWorkspace({ onLegacy }: { onLegacy: () => void }) {
  const { has } = usePermissions()
  const available = VIEWS.filter(([, , permission]) => has(permission))
  const { today, year } = fiscalYear()
  const [active, setActive] = useState<View>(available[0]?.[0] ?? 'dashboard')
  const [from, setFrom] = useState(`${year}-04-01`)
  const [to, setTo] = useState(today)
  const [query, setQuery] = useState('')
  const search = useDebouncedValue(query.trim())
  const [page, setPage] = useState({ offset: 0, revision: undefined as string | undefined })
  const [selected, setSelected] = useState<{ id: string; revision: string } | null>(null)
  const [action, setAction] = useState<'export' | 'recovery' | null>(null)
  const [notice, setNotice] = useState('')
  const isLatestCollection = active === 'stock' || active === 'ledgers'
  const invalid = !isLatestCollection && (!from || !to || from > to)
  const args = {
    p_view: active, p_from: isLatestCollection ? `${year}-04-01` : from, p_to: isLatestCollection ? today : to,
    p_query: search, p_offset: page.offset, p_revision: page.revision,
  }
  const key = JSON.stringify(args)
  const model = useAsync(async () => ({
    key, data: invalid || !available.length ? null : await browse(args),
  }), [key, invalid, available.length])
  const data = model.data?.key === key ? model.data.data : null
  const current = data && !('changed' in data) ? data : null
  const loading = model.loading || query.trim() !== search || (model.data?.key !== key && !model.error)
  const resetPage = () => setPage({ offset: 0, revision: undefined })
  const reload = () => { resetPage(); model.reload() }
  const isOverview = active === 'dashboard' || active === 'monitor'
  const titles = available.find(([id]) => id === active)
  const activeTitle = titles?.[1] ?? 'TallyPrime'

  async function exportFiltered(format: 'xlsx' | 'csv') {
    if (!current) return
    setAction('export')
    setNotice('')
    try {
      const rows: Row[] = []
      for (let offset = 0; offset < current.total; offset += EXPORT_PAGE) {
        const chunk = await browse({ ...args, p_export: true, p_revision: current.revision, p_offset: offset })
        if ('changed' in chunk || chunk.total !== current.total) {
          throw new Error('The Tally dataset changed during export. Refresh and try again.')
        }
        rows.push(...chunk.rows)
      }
      const keys = [...new Set(rows.flatMap((r) => Object.keys(r.details)))].filter((field) => !['guid', 'detail_available'].includes(field))
      const columns: CellValue[][] = [
        ['Name or reference', 'Category', 'Date', 'Coverage', ...keys.map(label)],
        ...rows.map((r) => [r.name, r.category, r.record_date ?? '', label(current.status), ...keys.map((field) => {
          const cell = r.details[field]
          return cell === undefined || cell === null ? 'Unavailable' : isScalar(cell) ? formatValue(cell) : JSON.stringify(cell)
        })]),
      ]
      const { downloadSheets } = await import('@/features/products/spreadsheet')
      const suffix = isLatestCollection ? 'latest' : `${from}-${to}`
      await downloadSheets([{ name: activeTitle.slice(0, 31), rows: columns }], `tally-${active}-${suffix}`, format)
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'The Tally export failed.')
    } finally {
      setAction(null)
    }
  }

  async function requestRecovery() {
    setAction('recovery')
    setNotice('')
    try {
      const { error } = await requireSupabase().rpc('tally_v2_request_recovery')
      setNotice(error ? 'The reconciliation request failed.' : 'Reconciliation requested. Voucher checkpoints will wait for a verified full run.')
      reload()
    } finally {
      setAction(null)
    }
  }

  return <>
    <PageHeader actions={<>
      <Button variant="outline" onClick={onLegacy}>Original snapshot</Button>
      <Button variant="outline" onClick={reload}><RefreshCw className="size-4" /> Refresh view</Button>
    </>} />
    {!available.length ? <EmptyState icon={BookOpen} title="No financial views assigned"
      description="Ask an ERP administrator to review your Tally permissions." /> : <>
      <Card className="mb-4"><CardContent className="space-y-3 p-4">
        <p className="text-sm">TallyPrime is the accounting source of truth. ERP views are read-only.</p>
        <div className="flex flex-wrap items-end gap-3">
          <div className="space-y-1">
            <Label htmlFor="tally-view">View</Label>
            <Select value={active} onValueChange={(value) => { setActive(value as View); setQuery(''); setNotice(''); resetPage() }}>
              <SelectTrigger id="tally-view" className="min-w-48"><SelectValue /></SelectTrigger>
              <SelectContent>{available.map(([id, title]) => <SelectItem key={id} value={id}>{title}</SelectItem>)}</SelectContent>
            </Select>
          </div>
          {!isLatestCollection && <><div className="space-y-1">
            <Label htmlFor="tally-fy">Financial year</Label>
            <Select value={from.slice(5) === '04-01' ? from.slice(0, 4) : 'custom'} onValueChange={(value) => {
              if (value === 'custom') return
              setFrom(`${value}-04-01`)
              setTo(Number(value) === year ? today : `${Number(value) + 1}-03-31`)
              resetPage()
            }}>
              <SelectTrigger id="tally-fy" className="w-36"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="custom">Custom</SelectItem>
                {Array.from({ length: Math.max(1, year - 2024) }, (_, index) => year - index).map((fy) =>
                  <SelectItem key={fy} value={String(fy)}>{fy}–{String(fy + 1).slice(-2)}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1"><Label htmlFor="tally-v2-from">From</Label>
            <Input id="tally-v2-from" type="date" value={from} onChange={(event) => { setFrom(event.target.value); resetPage() }} />
          </div>
          <div className="space-y-1"><Label htmlFor="tally-v2-to">To</Label>
            <Input id="tally-v2-to" type="date" value={to} onChange={(event) => { setTo(event.target.value); resetPage() }} />
          </div></>}
          {!isOverview && <div className="space-y-1"><Label htmlFor="tally-v2-query">Search</Label>
            <Input id="tally-v2-query" type="search" maxLength={120} value={query}
              onChange={(event) => { setQuery(event.target.value); resetPage() }} />
          </div>}
          {!isOverview && has('tally.export') && !!current?.total && !loading && <DropdownMenu>
            <DropdownMenuTrigger asChild><Button variant="outline" disabled={!!action}>
              <Download className="size-4" /> {action === 'export' ? 'Preparing export…' : 'Export filtered results'}
            </Button></DropdownMenuTrigger>
            <DropdownMenuContent>
              <DropdownMenuItem onSelect={() => void exportFiltered('csv')}>CSV</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => void exportFiltered('xlsx')}>Excel</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>}
          {active === 'monitor' && <Button variant="outline" disabled={!!action} onClick={() => void requestRecovery()}>
            Request full reconciliation
          </Button>}
        </div>
        {current?.published_at && <p className="text-sm text-muted-foreground">
          {isLatestCollection ? 'Latest collection as of ' : 'Published '}
          {new Date(current.published_at).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} IST
        </p>}
        {current?.status === 'verified' && current.qualification?.period_basis === 'as_of' && current.qualification.as_of &&
          <p className="text-sm font-medium">Balances as of {current.qualification.as_of}</p>}
        {notice && <p role="status" className="text-sm">{notice}</p>}
      </CardContent></Card>
      {invalid ? <p role="alert">Enter a valid start and end date.</p>
        : loading ? <LoadingState variant="table" />
        : model.error ? <ErrorState message={model.error.message} onRetry={model.reload} />
        : data && 'changed' in data ? <EmptyState icon={BookOpen} title="Tally has synced new data"
          action={<Button onClick={reload}>Load latest results</Button>} />
        : current ? <>
          {current.status === 'unreconciled' && <p className="mb-4 rounded-md border bg-muted p-3 text-sm">
            Historical coverage is unreconciled for this period. Financial totals are unavailable.
          </p>}
          {current.scopes && <div className="mb-4 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {current.scopes.map((scope) => <Card key={scope.scope}><CardContent className="p-3 text-sm">
              <p className="font-medium">{scope.scope.split(':').map(label).join(' · ')}</p>
              <p className="text-muted-foreground">{scope.recovery ? 'Reconciliation required' : scope.updated_at
                ? `Last synced ${new Date(scope.updated_at).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} IST` : 'Awaiting sync'}</p>
              {scope.checkpoint && <p>AlterID checkpoint {scope.checkpoint}</p>}
              {!!scope.pending && <p>{scope.pending} pending transfers</p>}
              {scope.audit && <p>{scope.audit.matched ? 'Voucher identities match' : 'Voucher identities need reconciliation'}</p>}
            </CardContent></Card>)}
          </div>}
          {current.financial && <div className="mb-4 grid gap-2 sm:grid-cols-3">
            {Object.entries(current.financial).map(([view, verified]) => <Card key={view}><CardContent className="p-3 text-sm">
              <p className="font-medium">{label(view)}</p>
              <Button variant="link" className="h-auto p-0" onClick={() => { setActive(view as View); resetPage() }}>
                {verified ? 'View verified report' : 'Unavailable for this period'}
              </Button>
            </CardContent></Card>)}
          </div>}
          {!!current.highlights?.length && <div className="mb-4 grid gap-2 sm:grid-cols-3">
            {current.highlights.map(({ name, amount }) => <Card key={name}><CardContent className="p-3 text-sm">
              <p className="font-medium">{name}</p>
              <p className="text-lg tabular-nums">{amount}</p>
            </CardContent></Card>)}
          </div>}
          {current.status === 'unavailable' ? <EmptyState icon={BookOpen} title="Tally values unavailable"
            description="The connector has yet to verify data for this view and period." /> : <>
            <DataTable key={active} data={current.rows} getRowId={(row) => row.id} searchable={false} pageSize={Math.max(PAGE, isOverview ? current.rows.length : PAGE)}
              columns={[...displayColumns(active, current.rows), ...(!isOverview ? [{
                id: 'detail', header: 'Details', cell: (row: Row) => <Button variant="ghost" size="sm"
                  onClick={() => setSelected({ id: row.id, revision: current.revision })}>View</Button>,
              }] : [])]} emptyState={{ title: 'No matching Tally records', icon: BookOpen }} />
            {!isOverview && current.total > PAGE && <div className="mt-3 flex items-center justify-between">
              <span className="text-sm text-muted-foreground">
                {page.offset + 1}–{page.offset + current.rows.length} of {current.total.toLocaleString('en-IN')}
              </span>
              <div className="flex gap-2">
                <Button variant="outline" disabled={!page.offset} onClick={() =>
                  setPage({ offset: page.offset - PAGE, revision: current.revision })}>Previous</Button>
                <Button variant="outline" disabled={page.offset + PAGE >= current.total} onClick={() =>
                  setPage({ offset: page.offset + PAGE, revision: current.revision })}>Next</Button>
              </div>
            </div>}
          </>}
        </> : null}
    </>}
    <Dialog open={!!selected} onOpenChange={(open) => { if (!open) setSelected(null) }}>
      {selected && <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-4xl">
        <DialogHeader><DialogTitle>TallyPrime record</DialogTitle>
          <DialogDescription>Values shown as returned by TallyPrime.</DialogDescription></DialogHeader>
        <Drilldown args={{ ...args, p_id: selected.id, p_revision: selected.revision, p_offset: 0 }} />
      </DialogContent>}
    </Dialog>
  </>
}

function Drilldown({ args }: { args: BrowseArgs }) {
  const key = JSON.stringify(args)
  const info = useAsync(() => browse(args), [key])
  if (info.loading) return <LoadingState />
  if (info.error) return <ErrorState message={info.error.message} onRetry={info.reload} />
  if (!info.data || 'changed' in info.data) return <p>Refresh the view to open this record.</p>
  const row = info.data.rows[0]
  if (!row) return <p>Record unavailable.</p>
  const restricted = row.details.detail_available === false
  return <>
    <p className="font-medium">{row.name}</p>
    {restricted && <p className="text-sm text-muted-foreground">Some voucher details require additional permissions.</p>}
    <DetailFields details={Object.fromEntries(Object.entries(row.details).filter(([key]) => !RAW_FLAGS.has(key)))} />
  </>
}

function DetailFields({ details }: { details: Record<string, Json> }) {
  return <dl className="space-y-2 text-sm">
    {Object.entries(details).map(([key, value]) => <div key={key}>
      <dt className="font-medium">{label(key)}</dt>
      <dd className="ml-3">
        {Array.isArray(value) ? value.length ? <ol className="space-y-2">
          {value.map((entry, index) => <li className="rounded-md border p-2" key={index}>
            {entry && typeof entry === 'object' && !Array.isArray(entry)
              ? <DetailFields details={entry as Record<string, Json>} /> : formatValue(entry)}
          </li>)}
        </ol> : 'Unavailable'
          : value && typeof value === 'object' ? <DetailFields details={value as Record<string, Json>} /> : formatValue(value)}
      </dd>
    </div>)}
  </dl>
}
