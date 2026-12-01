import { BookOpen, RefreshCw } from 'lucide-react'
import { useState } from 'react'

import { usePermissions } from '@/auth/use-permissions'
import { DataTable, type DataTableColumn } from '@/components/common/data-table'
import { EmptyState } from '@/components/common/empty-state'
import { ErrorState } from '@/components/common/error-state'
import { LoadingState } from '@/components/common/loading-state'
import { PageHeader } from '@/components/common/page-header'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { AccountingExport } from '@/features/accounting/accounting-ui'
import { useAsync } from '@/hooks/use-async'
import { useDebouncedValue } from '@/hooks/use-debounced-value'
import { formatDate } from '@/lib/format'
import { requireSupabase } from '@/lib/supabase'
import type { Database } from '@/types/database'
import { TallyWorkspace } from './tally-workspace'

const COLLECTIONS = {
  voucher: 'Vouchers', ledger: 'Ledgers', stock_item: 'Stock items', stock_group: 'Stock groups',
}
const PAGE_SIZE = 50
const STATUS = {
  complete: 'Latest sync completed', failed: 'Latest sync failed',
  expired: 'Latest sync timed out', running: 'Sync in progress',
}

type Kind = keyof typeof COLLECTIONS
type Entry = Record<string, string | null>
type Row = {
  kind: Kind
  source_id: string
  name: string
  category: string | null
  voucher_date: string | null
  details: {
    party?: string | null
    narration?: string | null
    optional?: boolean | null
    cancelled?: boolean | null
    opening_balance?: string | null
    closing_balance?: string | null
    unit?: string | null
    ledger_entries?: Entry[]
    inventory_entries?: Entry[]
  }
}
type Browse = {
  snapshot: string | null
  published_at: string | null
  books_start: string | null
  coverage_end: string | null
  latest_status: keyof typeof STATUS | null
  latest_started_at: string | null
  counts: Partial<Record<Kind, number>> | null
  total: number
  rows: Row[]
}
type BrowseArgs = Database['public']['Functions']['tally_browse']['Args']

async function browse<T>(args: BrowseArgs): Promise<T> {
  const { data, error } = await requireSupabase().rpc('tally_browse', args)
  if (error) throw new Error('TallyPrime data could not be loaded.')
  return data as T
}

function voucherStatus(row: Row) {
  if (row.details.cancelled) return 'Cancelled'
  if (row.details.optional) return 'Optional'
  if (row.details.cancelled === false && row.details.optional === false) return 'Regular'
  return 'Unavailable'
}

const formatSyncTime = (value: string) =>
  new Date(value).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) + ' IST'

const column = (id: string, header: string, value: (row: Row) => string): DataTableColumn<Row> & {
  value: (row: Row) => string
} => ({ id, header, value, cell: (row) => value(row) || '—' })

function columnsFor(kind: Kind) {
  if (kind === 'voucher') return [
    column('date', 'Date', (r) => r.voucher_date ?? ''),
    column('number', 'Voucher no.', (r) => r.name),
    column('category', 'Voucher type', (r) => r.category ?? ''),
    column('party', 'Party', (r) => r.details.party ?? ''),
    column('status', 'Status', voucherStatus),
  ]
  const columns = [column('name', 'Name', (r) => r.name), column('category', 'Parent group', (r) => r.category ?? '')]
  if (kind === 'stock_item') columns.push(column('unit', 'Unit', (r) => r.details.unit ?? ''))
  if (kind !== 'stock_group') columns.push(
    column('opening', 'Opening balance', (r) => r.details.opening_balance ?? ''),
    column('closing', 'Closing balance', (r) => r.details.closing_balance ?? ''),
  )
  return columns
}

export default function TallyPage() {
  const [legacy, setLegacy] = useState(false)
  return legacy ? <TallySnapshot onClose={() => setLegacy(false)} /> : <TallyWorkspace onLegacy={() => setLegacy(true)} />
}

function TallySnapshot({ onClose }: { onClose: () => void }) {
  const { has } = usePermissions()
  const available = Object.entries(COLLECTIONS).filter(([key]) =>
    has(key === 'voucher' || key === 'ledger' ? 'tally_financial.read' : 'tally_inventory.read'))
  const [kind, setKind] = useState<Kind>((available[0]?.[0] ?? 'voucher') as Kind)
  const [query, setQuery] = useState('')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [position, setPosition] = useState<{ offset: number; snapshot?: string }>({ offset: 0 })
  const [selected, setSelected] = useState<{ sourceId: string; snapshot: string } | null>(null)
  const term = useDebouncedValue(query.trim())
  const invalidDates = kind === 'voucher' && !!from && !!to && from > to
  const requestKey = JSON.stringify([kind, term, from, to, position.offset, position.snapshot])
  const result = useAsync(
    async () => ({
      key: requestKey,
      response: invalidDates ? null : await browse<Browse | { changed: true }>({
        p_kind: kind,
        p_query: term,
        p_from: kind === 'voucher' && from ? from : undefined,
        p_to: kind === 'voucher' && to ? to : undefined,
        p_offset: position.offset,
        p_snapshot: position.snapshot,
      }),
    }),
    [requestKey, invalidDates],
  )
  const response = result.data?.key === requestKey ? result.data.response : null
  const data = response && !('changed' in response) ? response : null
  const changed = !!response && 'changed' in response
  const waiting = result.loading || query.trim() !== term || (!result.error && result.data?.key !== requestKey)
  const columns = columnsFor(kind)
  const reset = () => setPosition({ offset: 0 })
  const refresh = () => { reset(); result.reload() }

  return (
    <>
      <PageHeader actions={<>
        <Button variant="outline" onClick={onClose}>Financial workspace</Button>
        <Button variant="outline" onClick={refresh} disabled={waiting}>
          <RefreshCw className="size-4" /> Refresh view
        </Button>
      </>} />
      <Card className="mb-4">
        <CardContent className="space-y-3 p-4">
          <p className="text-sm">TallyPrime is the accounting source of truth. This page shows a read-only snapshot.</p>
          {data?.published_at && <p className="text-sm text-muted-foreground">
            Published {formatSyncTime(data.published_at)}
            {data.books_start && data.coverage_end && <> · Voucher coverage {formatDate(data.books_start)} to {formatDate(data.coverage_end)}</>}
          </p>}
          {data?.latest_status && <p role="status" className="text-sm font-medium">
            {STATUS[data.latest_status]}{data.latest_started_at && <> · Started {formatSyncTime(data.latest_started_at)}</>}
          </p>}
          {data?.counts && <p className="text-sm text-muted-foreground">
            {(Object.keys(COLLECTIONS) as Kind[]).flatMap((key) => {
              const count = data.counts?.[key]
              return count === undefined ? [] : [`${COLLECTIONS[key]} ${count.toLocaleString('en-IN')}`]
            }).join(' · ')}
          </p>}
          <div className="flex flex-wrap items-end gap-3">
            <div className="space-y-1">
              <Label htmlFor="tally-collection">Collection</Label>
              <Select value={kind} onValueChange={(value) => { setKind(value as Kind); setQuery(''); reset() }}>
                <SelectTrigger id="tally-collection" className="w-44"><SelectValue /></SelectTrigger>
                <SelectContent>{available.map(([key, label]) => <SelectItem key={key} value={key}>{label}</SelectItem>)}</SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="tally-search">Search</Label>
              <Input id="tally-search" type="search" maxLength={120} value={query} onChange={(e) => { setQuery(e.target.value); reset() }} />
            </div>
            {kind === 'voucher' && <>
              <div className="space-y-1"><Label htmlFor="tally-from">From</Label><Input id="tally-from" type="date" value={from}
                onChange={(e) => { setFrom(e.target.value); reset() }} /></div>
              <div className="space-y-1"><Label htmlFor="tally-to">To</Label><Input id="tally-to" type="date" value={to}
                onChange={(e) => { setTo(e.target.value); reset() }} /></div>
            </>}
            {has('tally.export') && data?.rows.length && !waiting ? <AccountingExport title="Export current page"
              fileStem={`tally-${kind}-page-${position.offset / PAGE_SIZE + 1}`} rows={data.rows} columns={columns} /> : null}
          </div>
        </CardContent>
      </Card>
      {invalidDates ? <p role="alert" className="text-sm text-destructive">The end date must be on or after the start date.</p>
        : waiting ? <LoadingState variant="table" />
        : result.error ? <ErrorState message={result.error.message} onRetry={result.reload} />
        : changed ? <EmptyState icon={BookOpen} title="A new TallyPrime snapshot is available"
          action={<Button onClick={reset}>Load latest snapshot</Button>} />
        : !data?.snapshot ? <EmptyState icon={BookOpen} title="No TallyPrime snapshot available"
          description="Data will appear here after the Windows connector completes a sync." />
        : <>
          <DataTable key={kind} columns={kind === 'voucher' ? [...columns, {
            id: 'details', header: 'Details', align: 'right',
            cell: (row) => <Button variant="ghost" size="sm" aria-label={`View voucher ${row.name}`}
              onClick={() => setSelected({ sourceId: row.source_id, snapshot: data.snapshot! })}>View</Button>,
          }] : columns} data={data.rows} getRowId={(row) => row.source_id} searchable={false} pageSize={PAGE_SIZE}
          emptyState={{ icon: BookOpen, title: 'No records match the filters' }} />
          {data.total > PAGE_SIZE && <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm text-muted-foreground">
              {position.offset + 1}–{position.offset + data.rows.length} of {data.total.toLocaleString('en-IN')}
            </p>
            <div className="flex gap-2">
              <Button variant="outline" disabled={!position.offset} onClick={() => setPosition({
                offset: position.offset - PAGE_SIZE, snapshot: data.snapshot!,
              })}>Previous</Button>
              <Button variant="outline" disabled={position.offset + PAGE_SIZE >= data.total} onClick={() => setPosition({
                offset: position.offset + PAGE_SIZE, snapshot: data.snapshot!,
              })}>Next</Button>
            </div>
          </div>}
        </>}
      <Dialog open={!!selected} onOpenChange={(open) => { if (!open) setSelected(null) }}>
        {selected && <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-3xl">
          <DialogHeader><DialogTitle>TallyPrime voucher</DialogTitle>
            <DialogDescription>Amounts and quantities as reported by TallyPrime.</DialogDescription></DialogHeader>
          <VoucherDetail sourceId={selected.sourceId} snapshot={selected.snapshot} />
        </DialogContent>}
      </Dialog>
    </>
  )
}

function VoucherDetail({ sourceId, snapshot }: { sourceId: string; snapshot: string }) {
  const result = useAsync(() => browse<{ record: Row | null } | { changed: true }>({
    p_kind: 'voucher', p_source_id: sourceId, p_snapshot: snapshot,
  }), [sourceId, snapshot])
  if (result.loading) return <LoadingState />
  if (result.error) return <ErrorState message={result.error.message} onRetry={result.reload} />
  if (result.data && 'changed' in result.data) return <p>A new snapshot is available. Close this voucher and refresh the view.</p>
  const row = result.data?.record
  if (!row) return <p>This voucher is unavailable.</p>
  return <>
    <p className="text-sm font-medium">{row.category} {row.name} · {row.voucher_date} · {voucherStatus(row)}</p>
    {row.details.party && <p className="text-sm">{row.details.party}</p>}
    {row.details.narration && <p className="whitespace-pre-wrap text-sm">{row.details.narration}</p>}
    <Entries title="Ledger entries" rows={row.details.ledger_entries}
      columns={[['ledger', 'Ledger'], ['amount', 'Signed amount']]} />
    <Entries title="Inventory entries" rows={row.details.inventory_entries}
      columns={[['item', 'Item'], ...(row.details.inventory_entries?.some((entry) => entry.movement)
        ? [['movement', 'Movement'] as [string, string]] : []), ['actual_quantity', 'Actual quantity'], ['billed_quantity', 'Billed quantity'],
        ['rate', 'Rate'], ['amount', 'Signed amount']]} />
  </>
}

function Entries({ title, rows, columns }: { title: string; rows?: Entry[]; columns: [string, string][] }) {
  if (!rows?.length) return <p className="text-sm text-muted-foreground">{title} unavailable in the export.</p>
  return <section className="space-y-2">
    <h3 className="text-sm font-medium">{title}</h3>
    <Table>
      <TableHeader><TableRow>{columns.map(([key, label]) => <TableHead key={key}>{label}</TableHead>)}</TableRow></TableHeader>
      <TableBody>{rows.map((row, index) => <TableRow key={index}>
        {columns.map(([key]) => <TableCell key={key}>{row[key] ?? '—'}</TableCell>)}
      </TableRow>)}</TableBody>
    </Table>
  </section>
}
