import { AlertTriangle, ArrowLeft, Download, FileSpreadsheet, Loader2, PencilLine, RefreshCw, Search, Trash2, X } from 'lucide-react'
import { useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'

import { ConfirmDialog } from '@/components/common/confirm-dialog'
import { FileUploadPanel } from '@/components/common/file-upload-panel'
import { PaginationBar } from '@/components/common/pagination-bar'
import { StatusBadge } from '@/components/common/status-badge'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { money } from '@/features/billing/billing-model'
import { ProductPicker } from '@/features/inventory/pickers'
import type { RawCell, WorkbookCells } from '@/features/products/spreadsheet'
import { lookupProducts, lookupRows } from '@/features/sales/so-excel-import-lookup'
import {
  IMPORT_FIELD_LABELS, ROW_TAG_META, SO_IMPORT_EXTENSIONS, SO_IMPORT_LIMITS, SO_IMPORT_TEMPLATE_INSTRUCTIONS, SO_IMPORT_TEMPLATE_ROWS,
  buildImportLines, classifyRows, columnLetter, countDataRows, detectHeaderRow, emptyLookup, errorReportRows, extractRows, mappingProblems,
  readIdentifier, rowMatchesSearch, sheetColumns, suggestMapping, summarize, totalQuantityLabel,
  type ColumnMapping, type DuplicateMode, type ImportField, type ImportRow, type ImportedLine, type LookupState, type RowOverride, type RowTag,
} from '@/features/sales/so-excel-import-model'
import { describeDataError } from '@/lib/errors'
import { formatFileSize, formatNumber, toIsoDate } from '@/lib/format'
import { cn } from '@/lib/utils'
import { soImportLookupDeps } from '@/services/so-excel-import'

export interface SoExcelImportResult {
  lines: ImportedLine[]
  mode: 'append' | 'replace'
  fileName: string
  combinedRows: number
  skippedRows: number
}

const STEPS = ['Upload Excel', 'Map Columns', 'Match and Review Products', 'Import into Sales Order'] as const
type Filter = 'ALL' | 'BLOCKING' | RowTag
const FILTERS: { value: Filter; label: string }[] = [
  { value: 'ALL', label: 'All rows' }, { value: 'BLOCKING', label: 'Not importable' }, { value: 'MATCHED', label: 'Matched' },
  { value: 'NOT_FOUND', label: 'Product not found' }, { value: 'INVALID_QTY', label: 'Invalid quantity' }, { value: 'CONFLICT', label: 'Identifier conflict' },
  { value: 'REVIEW', label: 'Requires review' }, { value: 'DUPLICATE', label: 'Duplicate product' }, { value: 'INSUFFICIENT_STOCK', label: 'Insufficient stock' },
]

function Stepper({ step }: { step: number }) {
  return (
    <ol className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-4" aria-label="Import steps" data-testid="so-import-steps">
      {STEPS.map((s, i) => (
        <li key={s} aria-current={i === step ? 'step' : undefined}
          className={cn('flex items-center gap-2 rounded-lg border px-2.5 py-1.5', i === step ? 'border-primary bg-accent font-medium text-accent-foreground'
            : i < step ? 'text-green-700' : 'text-muted-foreground')}>
          <span className={cn('flex size-5 shrink-0 items-center justify-center rounded-full text-[11px]',
            i < step ? 'bg-green-100 text-green-700' : i === step ? 'bg-primary text-primary-foreground' : 'bg-gray-100')}>{i < step ? '✓' : i + 1}</span>
          {s}
        </li>
      ))}
    </ol>
  )
}

/**
 * Excel import into one sales order: upload → map columns → match against the Product Master and review →
 * add the lines to the order form. Read-only: nothing is saved here; the order is saved with its own button.
 */
export function SoExcelImportDialog({ context, existingLineCount = 0, onClose, onImport }: {
  /** 'list': started on the Sales Orders list (a new order opens); 'form': on the order form (append or replace). */
  context: 'list' | 'form'
  /** Product lines already on the form. */
  existingLineCount?: number
  onClose: () => void
  onImport: (result: SoExcelImportResult) => void
}) {
  const [step, setStep] = useState(0)
  const [file, setFile] = useState<File | null>(null)
  const [workbook, setWorkbook] = useState<WorkbookCells | null>(null)
  const [sheet, setSheet] = useState('')
  const [reading, setReading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [mapping, setMapping] = useState<ColumnMapping>({ ean: null, sku: null, quantity: null })
  const [rows, setRows] = useState<ImportRow[]>([])
  const [lookup, setLookup] = useState<LookupState>(emptyLookup)
  const [overrides, setOverrides] = useState<Record<string, RowOverride>>({})
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null)
  const [dupMode, setDupMode] = useState<DuplicateMode>('combine')
  const [filter, setFilter] = useState<Filter>('ALL')
  const [term, setTerm] = useState('')
  const [page, setPage] = useState(0)
  const [pageSize, setPageSize] = useState(SO_IMPORT_LIMITS.pageSize)
  const [editing, setEditing] = useState<string | null>(null)
  const [mode, setMode] = useState<'append' | 'replace'>('append')
  const [confirm, setConfirm] = useState<null | 'valid' | 'all'>(null)
  const imported = useRef(false)
  const lookupRun = useRef(0)
  const busy = reading || progress !== null

  const sheetRows: RawCell[][] = useMemo(() => (workbook && sheet ? workbook.cells(sheet) : []), [workbook, sheet])
  const headerRow = useMemo(() => detectHeaderRow(sheetRows), [sheetRows])
  const columns = useMemo(() => sheetColumns(sheetRows, headerRow), [sheetRows, headerRow])
  const dataCount = useMemo(() => (headerRow < 0 ? 0 : countDataRows(sheetRows, headerRow)), [sheetRows, headerRow])
  const tooMany = dataCount > SO_IMPORT_LIMITS.maxRows
  const classified = useMemo(() => classifyRows(rows, lookup, overrides), [rows, lookup, overrides])
  const summary = useMemo(() => summarize(classified), [classified])
  const built = useMemo(() => buildImportLines(classified, dupMode), [classified, dupMode])
  const shown = useMemo(() => classified.filter((r) => (filter === 'ALL' || (filter === 'BLOCKING' ? !r.importable : r.tags.includes(filter))) && rowMatchesSearch(r, term)),
    [classified, filter, term])
  const pageRows = shown.slice(page * pageSize, (page + 1) * pageSize)
  const problems = mappingProblems(mapping)

  const chooseSheet = (wb: WorkbookCells, name: string) => {
    setSheet(name)
    const cells = wb.cells(name)
    setMapping(suggestMapping(sheetColumns(cells, detectHeaderRow(cells))))
  }
  const onFile = async (f: File | null) => {
    setFile(f); setWorkbook(null); setSheet(''); setError(null); setRows([]); setOverrides({}); setLookup(emptyLookup())
    if (!f) return
    setReading(true)
    try {
      // Let the spinner paint before the (synchronous) parsing starts.
      await new Promise((r) => setTimeout(r, 0))
      const { parseWorkbookCells } = await import('@/features/products/spreadsheet')
      const wb = await parseWorkbookCells(await f.arrayBuffer(), { csv: f.name.toLowerCase().endsWith('.csv') })
      if (!wb.sheetNames.length) throw new Error('The workbook has no worksheets.')
      setWorkbook(wb)
      // The first sheet whose headers name Quantity and EAN or SKU (an instructions sheet may come first);
      // otherwise the first sheet with any data. The user can choose another one.
      const recognised = wb.sheetNames.find((n) => {
        const cells = wb.cells(n)
        return mappingProblems(suggestMapping(sheetColumns(cells, detectHeaderRow(cells)))).length === 0
      })
      chooseSheet(wb, recognised ?? wb.sheetNames.find((n) => wb.cells(n).some((r) => r.some((c) => c.text.trim() !== ''))) ?? wb.sheetNames[0])
    } catch (e) {
      setFile(null)
      setError(e instanceof Error && !('code' in e) ? `The file could not be read: ${e.message}` : describeDataError(e))
    } finally {
      setReading(false)
    }
  }

  const runLookup = async (target: ImportRow[], base: LookupState) => {
    // Batches still in flight after a failure must not report progress for a finished search.
    const run = ++lookupRun.current
    setError(null)
    setProgress({ done: 0, total: 1 })
    try {
      const next = await lookupRows(target, base, soImportLookupDeps, (done, total) => { if (lookupRun.current === run) setProgress({ done, total }) })
      if (lookupRun.current === run) setLookup(next)
      return lookupRun.current === run
    } catch (e) {
      if (lookupRun.current === run) setError(`The Product Master could not be searched: ${describeDataError(e)} Nothing was lost — try again.`)
      return false
    } finally {
      if (lookupRun.current === run) { lookupRun.current++; setProgress(null) }
    }
  }
  const searchProducts = async () => {
    const extracted = extractRows(sheetRows, headerRow, mapping)
    setRows(extracted); setOverrides({}); setFilter('ALL'); setTerm(''); setPage(0); setEditing(null)
    const fresh = emptyLookup()
    setLookup(fresh)
    if (await runLookup(extracted, fresh)) setStep(2)
  }
  /** Searches again for every row that is not importable (products may have been added meanwhile). */
  const retryFailed = () => {
    const failed = classified.filter((r) => !r.importable).map((r) => r.row)
    const base: LookupState = { ...lookup, searchedSkus: new Set(lookup.searchedSkus), searchedCodes: new Set(lookup.searchedCodes) }
    for (const r of failed) { base.searchedSkus.delete(r.sku.toLowerCase()); base.searchedCodes.delete(r.ean) }
    void runLookup(failed, base)
  }
  const updateRow = (key: string, patch: Partial<ImportRow>) => setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...patch } : r)))
  const correctIdentifiers = (row: ImportRow, ean: string, sku: string) => {
    const e = readIdentifier({ text: ean, value: ean })
    const s = readIdentifier({ text: sku, value: sku })
    const next = { ...row, ean: e.value, sku: s.value, eanIssue: e.issue, skuIssue: s.issue, eanFromNumber: false, skuFromNumber: false }
    updateRow(row.key, next)
    setOverrides(({ [row.key]: _drop, ...rest }) => rest)
    void runLookup([next], lookup)
  }
  const chooseProduct = async (key: string, productId: string) => {
    setError(null)
    try {
      setLookup(await lookupProducts([productId], lookup, soImportLookupDeps))
      setOverrides((o) => ({ ...o, [key]: { productId } }))
      setEditing(null)
    } catch (e) {
      setError(`The product could not be loaded: ${describeDataError(e)}`)
    }
  }
  const removeRow = (key: string) => { setRows((rs) => rs.filter((r) => r.key !== key)); if (editing === key) setEditing(null) }

  const downloadTemplate = async () => {
    const { downloadSheets } = await import('@/features/products/spreadsheet')
    await downloadSheets([
      { name: 'Products', rows: SO_IMPORT_TEMPLATE_ROWS, textColumns: [0, 1], columnWidths: [18, 22, 10] },
      { name: 'Instructions', rows: SO_IMPORT_TEMPLATE_INSTRUCTIONS, columnWidths: [110] },
    ], 'sales-order-products-template', 'xlsx')
  }
  const downloadErrors = async () => {
    const { downloadSheets } = await import('@/features/products/spreadsheet')
    await downloadSheets([{ name: 'Rows not imported', rows: errorReportRows(classified), textColumns: [1, 2], columnWidths: [10, 18, 22, 10, 28, 90] }],
      `sales-order-import-errors-${toIsoDate(new Date())}`, 'xlsx')
  }
  const finish = () => {
    if (imported.current || built.lines.length === 0) return
    imported.current = true
    setConfirm(null)
    onImport({ lines: built.lines, mode, fileName: file?.name ?? 'Excel file', combinedRows: built.combinedRows, skippedRows: summary.blocking })
  }

  const tiles: [string, number, string][] = [
    ['Total Excel rows', summary.total, ''], ['Matched products', summary.matched, 'text-green-700'], ['Products not found', summary.notFound, 'text-red-700'],
    ['Duplicate products', summary.duplicates, 'text-amber-800'], ['Invalid quantities', summary.invalidQty, 'text-red-700'], ['Identifier conflicts', summary.conflicts, 'text-red-700'],
    ['Requires review', summary.review, 'text-amber-800'], ['Stock warnings', summary.stockWarnings, 'text-amber-800'],
  ]
  const stockUnknown = classified.some((r) => r.product) && classified.every((r) => !r.product || r.product.available === null)

  return (
    <Dialog open onOpenChange={(o) => { if (!o && !busy) onClose() }}>
      <DialogContent className="grid-cols-[minmax(0,1fr)] sm:max-w-6xl" data-testid="so-import-dialog" onInteractOutside={(e) => e.preventDefault()}>
        <DialogHeader>
          <DialogTitle>Import products from Excel</DialogTitle>
          <DialogDescription>Products are matched with the Product Master by EAN / barcode or SKU. Nothing is saved: the lines are added to the {context === 'list' ? 'new ' : ''}sales order form for you to review and save.</DialogDescription>
        </DialogHeader>
        <Stepper step={step} />
        {error && <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800" data-testid="so-import-error">{error}</p>}

        {step === 0 && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-muted-foreground">
              <p>.xlsx, .xls or .csv, up to {SO_IMPORT_LIMITS.maxFileMb} MB and {formatNumber(SO_IMPORT_LIMITS.maxRows)} rows. Any column names and order: you map them next.</p>
              <Button type="button" variant="outline" size="sm" onClick={() => void downloadTemplate()} data-testid="so-import-template"><Download /> Download sample template</Button>
            </div>
            {reading ? <p className="flex items-center gap-2 py-10 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" /> Reading the file…</p>
              : <FileUploadPanel accept={SO_IMPORT_EXTENSIONS} maxSizeMb={SO_IMPORT_LIMITS.maxFileMb} file={file} onFileChange={(f) => void onFile(f)} />}
            {workbook && file && (
              <div className="grid gap-3 rounded-lg border p-3 text-sm sm:grid-cols-3" data-testid="so-import-file-info">
                <p><span className="text-muted-foreground">File:</span> {file.name} · {formatFileSize(file.size)}</p>
                {workbook.sheetNames.length > 1 ? (
                  <div className="flex items-center gap-2"><Label htmlFor="so-import-sheet" className="shrink-0">Worksheet</Label>
                    <Select value={sheet} onValueChange={(v) => { if (v) chooseSheet(workbook, v) }}>
                      <SelectTrigger id="so-import-sheet" className="h-8"><SelectValue /></SelectTrigger>
                      <SelectContent>{workbook.sheetNames.map((n) => <SelectItem key={n} value={n}>{n}</SelectItem>)}</SelectContent>
                    </Select></div>
                ) : <p><span className="text-muted-foreground">Worksheet:</span> {sheet}</p>}
                <p data-testid="so-import-row-count"><span className="text-muted-foreground">Rows detected:</span> <span className="font-medium">{formatNumber(dataCount)}</span>{headerRow >= 0 && <span className="text-muted-foreground"> (headers in row {headerRow + 1}; blank rows ignored)</span>}</p>
                {tooMany && <p role="alert" className="text-red-700 sm:col-span-3">This sheet has more than {formatNumber(SO_IMPORT_LIMITS.maxRows)} rows. Split the file and import it in parts.</p>}
                {!tooMany && dataCount === 0 && <p role="alert" className="text-red-700 sm:col-span-3">No data rows were found below the headers{workbook.sheetNames.length > 1 ? ' on this worksheet' : ''}.</p>}
              </div>
            )}
            {context === 'list' && (
              <p className="text-xs text-muted-foreground">Creating several complete orders, with their customers, from one file? Use the <Link className="underline" to="/sales/orders/import" data-testid="so-import-multi-link">multi-order import</Link>.</p>
            )}
          </div>
        )}

        {step === 1 && (
          <div className="space-y-4">
            <div className="grid gap-3 sm:grid-cols-3">
              {(['ean', 'sku', 'quantity'] as ImportField[]).map((f) => (
                <div key={f} className="space-y-1">
                  <Label htmlFor={`so-map-${f}`}>{IMPORT_FIELD_LABELS[f]} {f === 'quantity' ? '*' : <span className="font-normal text-muted-foreground">(EAN or SKU)</span>}</Label>
                  <Select value={mapping[f] === null ? 'none' : String(mapping[f])} onValueChange={(v) => { if (v) setMapping((m) => ({ ...m, [f]: v === 'none' ? null : Number(v) })) }}>
                    <SelectTrigger id={`so-map-${f}`} className="w-full"><SelectValue /></SelectTrigger>
                    <SelectContent className="max-h-72"><SelectItem value="none">— Not mapped —</SelectItem>
                      {columns.map((c) => <SelectItem key={c.index} value={String(c.index)}>{c.label}</SelectItem>)}</SelectContent>
                  </Select>
                </div>
              ))}
            </div>
            {problems.length > 0 && <ul role="alert" className="list-inside list-disc text-sm text-red-700" data-testid="so-map-problems">{problems.map((p) => <li key={p}>{p}</li>)}</ul>}
            <div>
              <p className="mb-1 text-sm font-medium">First five rows</p>
              <div className="max-w-full overflow-x-auto rounded-lg border">
                <Table data-testid="so-map-preview">
                  <TableHeader><TableRow className="hover:bg-transparent"><TableHead className="w-16">Row</TableHead>
                    {columns.slice(0, 15).map((c) => {
                      const f = (['ean', 'sku', 'quantity'] as ImportField[]).find((k) => mapping[k] === c.index)
                      return <TableHead key={c.index} className={cn(f && 'bg-accent')}>{c.header || `Column ${columnLetter(c.index)}`}{f && <span className="block text-[11px] font-normal text-primary">→ {IMPORT_FIELD_LABELS[f]}</span>}</TableHead>
                    })}</TableRow></TableHeader>
                  <TableBody>{sheetRows.slice(headerRow + 1).map((r, i) => ({ r, n: headerRow + 2 + i })).filter(({ r }) => r && r.some((c) => c.text.trim())).slice(0, 5).map(({ r, n }) => (
                    <TableRow key={n}><TableCell className="text-muted-foreground">{n}</TableCell>
                      {columns.slice(0, 15).map((c) => <TableCell key={c.index} className="max-w-48 truncate">{r[c.index]?.text ?? ''}</TableCell>)}</TableRow>
                  ))}</TableBody>
                </Table>
              </div>
              {columns.length > 15 && <p className="mt-1 text-xs text-muted-foreground">{columns.length - 15} more column(s) not shown; they can still be mapped.</p>}
            </div>
            {progress && <p className="flex items-center gap-2 text-sm text-muted-foreground" role="status" data-testid="so-import-progress"><Loader2 className="size-4 animate-spin" /> Searching the Product Master… {progress.done} / {progress.total} batches</p>}
          </div>
        )}

        {step === 2 && (
          <div className="space-y-4">
            <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4" data-testid="so-import-summary">
              {tiles.map(([k, v, tone]) => (
                <div key={k} className="rounded-lg border px-3 py-2"><dt className="text-xs text-muted-foreground">{k}</dt><dd className={cn('text-lg font-semibold tabular-nums', v > 0 && tone)}>{formatNumber(v)}</dd></div>
              ))}
            </dl>
            {stockUnknown && <p className="text-xs text-muted-foreground">Available stock could not be read with your access; stock is checked again when the order is saved.</p>}
            <fieldset className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-lg border px-3 py-2 text-sm" data-testid="so-import-duplicates">
              <legend className="px-1 text-xs text-muted-foreground">Duplicate products ({summary.duplicates} row{summary.duplicates === 1 ? '' : 's'})</legend>
              <label className="flex items-center gap-2"><input type="radio" name="so-dup" checked={dupMode === 'combine'} onChange={() => setDupMode('combine')} /> Combine and sum the quantities</label>
              <label className="flex items-center gap-2"><input type="radio" name="so-dup" checked={dupMode === 'separate'} onChange={() => setDupMode('separate')} /> Keep as separate order lines</label>
              {dupMode === 'combine' && built.combinedRows > 0 && <span className="text-xs text-muted-foreground" data-testid="so-import-combined">{built.combinedRows} duplicate row{built.combinedRows === 1 ? '' : 's'} will be combined (only where price, GST and unit are identical).</span>}
            </fieldset>
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative w-64">
                <Search aria-hidden className="absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
                <Input aria-label="Search rows" className="pl-9" placeholder="Row, EAN, SKU or product" value={term} onChange={(e) => { setTerm(e.target.value); setPage(0) }} />
              </div>
              <Select value={filter} onValueChange={(v) => { if (v) { setFilter(v as Filter); setPage(0) } }}>
                <SelectTrigger aria-label="Status filter" className="w-52" data-testid="so-import-filter"><SelectValue /></SelectTrigger>
                <SelectContent>{FILTERS.map((f) => <SelectItem key={f.value} value={f.value}>{f.label}</SelectItem>)}</SelectContent>
              </Select>
              <div className="ml-auto flex flex-wrap gap-2">
                <Button type="button" variant="outline" size="sm" disabled={busy || summary.blocking === 0} onClick={retryFailed} data-testid="so-import-retry"><RefreshCw /> Retry failed matching</Button>
                <Button type="button" variant="outline" size="sm" disabled={summary.blocking === 0} onClick={() => void downloadErrors()} data-testid="so-import-error-report"><Download /> Download error report</Button>
              </div>
            </div>
            {progress && <p className="flex items-center gap-2 text-sm text-muted-foreground" role="status"><Loader2 className="size-4 animate-spin" /> Searching the Product Master…</p>}
            <div className="overflow-x-auto rounded-lg border">
              <Table data-testid="so-import-review">
                <TableHeader><TableRow className="hover:bg-transparent">
                  <TableHead>Excel Row</TableHead><TableHead>EAN</TableHead><TableHead>SKU</TableHead><TableHead className="min-w-40">Product Name</TableHead>
                  <TableHead className="w-24">Quantity</TableHead><TableHead className="text-right">Available Stock</TableHead><TableHead className="text-right">Price</TableHead>
                  <TableHead className="text-right">GST %</TableHead><TableHead className="text-right">Taxable Amount</TableHead><TableHead className="text-right">GST Amount</TableHead>
                  <TableHead className="text-right">Total</TableHead><TableHead className="min-w-48">Status</TableHead><TableHead>Action</TableHead>
                </TableRow></TableHeader>
                <TableBody>{pageRows.map((c) => {
                  const r = c.row
                  const p = c.product
                  return [
                    <TableRow key={r.key} className="align-top" data-testid={`so-import-row-${r.rowNumber}`}>
                      <TableCell className="tabular-nums">{r.rowNumber}</TableCell>
                      <TableCell className="font-mono text-xs">{r.ean || '—'}</TableCell>
                      <TableCell className="font-mono text-xs">{r.sku || '—'}</TableCell>
                      <TableCell>{p ? <>{p.name}<span className="block text-xs text-muted-foreground">{p.sku}{p.hsn ? ` · HSN ${p.hsn}` : ''} · {p.unit}</span></> : '—'}</TableCell>
                      <TableCell><Input aria-label={`Quantity row ${r.rowNumber}`} className="h-8 w-20" inputMode="decimal" value={r.quantity} onChange={(e) => updateRow(r.key, { quantity: e.target.value })} /></TableCell>
                      <TableCell className="text-right tabular-nums">{p && p.available !== null ? formatNumber(p.available) : '—'}</TableCell>
                      <TableCell className="text-right tabular-nums">{p && p.price !== null ? money(p.price) : '—'}</TableCell>
                      <TableCell className="text-right tabular-nums">{p && p.gstRate !== null ? `${p.gstRate}%` : '—'}</TableCell>
                      <TableCell className="text-right tabular-nums">{c.pricing ? money(c.pricing.taxable) : '—'}</TableCell>
                      <TableCell className="text-right tabular-nums">{c.pricing ? money(c.pricing.gst) : '—'}</TableCell>
                      <TableCell className="text-right font-medium tabular-nums">{c.pricing ? money(c.pricing.total) : '—'}</TableCell>
                      <TableCell>
                        <span className="flex flex-wrap gap-1">{c.tags.map((t) => <StatusBadge key={t} label={ROW_TAG_META[t].label} tone={ROW_TAG_META[t].tone} />)}</span>
                        {c.messages.map((m) => <span key={m} className="mt-1 block text-xs text-muted-foreground">{m}</span>)}
                        {!c.importable && c.candidates.map((cand) => (
                          <Button key={cand.id} type="button" size="sm" variant="outline" className="mt-1 mr-1 h-7" onClick={() => void chooseProduct(r.key, cand.id)}
                            disabled={!cand.active || cand.archived}>Use {cand.sku}</Button>
                        ))}
                      </TableCell>
                      <TableCell><span className="flex gap-1">
                        <Button type="button" size="icon-sm" variant="ghost" aria-label={`Correct row ${r.rowNumber}`} aria-expanded={editing === r.key} onClick={() => setEditing(editing === r.key ? null : r.key)}><PencilLine /></Button>
                        <Button type="button" size="icon-sm" variant="ghost" aria-label={`Remove row ${r.rowNumber}`} onClick={() => removeRow(r.key)}><Trash2 /></Button>
                      </span></TableCell>
                    </TableRow>,
                    editing === r.key && <TableRow key={`${r.key}-edit`} className="bg-muted/40 hover:bg-muted/40"><TableCell colSpan={13}><RowEditor row={r} busy={busy}
                      onSearch={(ean, sku) => correctIdentifiers(r, ean, sku)} onPick={(id) => void chooseProduct(r.key, id)} onClose={() => setEditing(null)} /></TableCell></TableRow>,
                  ]
                })}
                {pageRows.length === 0 && <TableRow><TableCell colSpan={13} className="py-6 text-center text-sm text-muted-foreground">No rows match this search or filter.</TableCell></TableRow>}
                </TableBody>
              </Table>
            </div>
            {shown.length > pageSize && <PaginationBar page={page} pageSize={pageSize} total={shown.length} onPageChange={setPage} onPageSizeChange={(s) => { setPageSize(s); setPage(0) }} pageSizes={[25, 50, 100]} />}
          </div>
        )}

        {step === 3 && (
          <div className="space-y-4" data-testid="so-import-confirm-step">
            <dl className="grid gap-2 text-sm sm:grid-cols-2">
              <div className="rounded-lg border px-3 py-2"><dt className="text-xs text-muted-foreground">Product lines to add</dt><dd className="text-lg font-semibold tabular-nums" data-testid="so-import-line-count">{formatNumber(built.lines.length)}</dd></div>
              <div className="rounded-lg border px-3 py-2"><dt className="text-xs text-muted-foreground">Total quantity</dt><dd className="text-lg font-semibold tabular-nums" data-testid="so-import-total-qty">{totalQuantityLabel(built.lines)}</dd></div>
              {built.combinedRows > 0 && <div className="rounded-lg border px-3 py-2 sm:col-span-2">{built.combinedRows} duplicate row{built.combinedRows === 1 ? '' : 's'} combined into existing lines.</div>}
              {summary.blocking > 0 && <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-amber-900 sm:col-span-2"><AlertTriangle className="mt-0.5 size-4 shrink-0" />
                {summary.blocking} row{summary.blocking === 1 ? '' : 's'} still {summary.blocking === 1 ? 'has' : 'have'} problems and will not be imported with "Import Valid Products". Go Back to fix them, or download the error report.</div>}
            </dl>
            {context === 'form' && existingLineCount > 0 && (
              <fieldset className="space-y-1 rounded-lg border px-3 py-2 text-sm" data-testid="so-import-mode">
                <legend className="px-1 text-xs text-muted-foreground">The order already has {existingLineCount} product line{existingLineCount === 1 ? '' : 's'}</legend>
                <label className="flex items-center gap-2"><input type="radio" name="so-import-mode" checked={mode === 'append'} onChange={() => setMode('append')} /> Add the imported products after them</label>
                <label className="flex items-center gap-2"><input type="radio" name="so-import-mode" checked={mode === 'replace'} onChange={() => setMode('replace')} /> Replace the existing product lines</label>
              </fieldset>
            )}
            <p className="text-xs text-muted-foreground">Price and GST % come from the Product Master; there is no customer-specific pricing. CGST + SGST or IGST follows the customer chosen on the order, and the totals are recalculated there. The order is not saved until you save it.</p>
          </div>
        )}

        <DialogFooter className="gap-2 sm:justify-between">
          <div>{step > 0 && <Button type="button" variant="outline" disabled={busy} onClick={() => { setError(null); setStep(step - 1) }}><ArrowLeft /> Back</Button>}</div>
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="outline" disabled={busy} onClick={onClose} data-testid="so-import-cancel"><X /> Cancel</Button>
            {step === 0 && <Button type="button" disabled={!workbook || busy || dataCount === 0 || tooMany} onClick={() => setStep(1)} data-testid="so-import-next">Next</Button>}
            {step === 1 && <Button type="button" disabled={busy || problems.length > 0} onClick={() => void searchProducts()} data-testid="so-import-search">{progress ? <Loader2 className="animate-spin" /> : <Search />} Search Products</Button>}
            {step === 2 && <Button type="button" disabled={busy || summary.matched === 0} onClick={() => setStep(3)} data-testid="so-import-continue">Next</Button>}
            {step === 3 && <>
              <Button type="button" variant="outline" disabled={built.lines.length === 0} onClick={() => setConfirm('valid')} data-testid="so-import-valid"><FileSpreadsheet /> Import Valid Products</Button>
              <Button type="button" disabled={built.lines.length === 0 || summary.blocking > 0} onClick={() => setConfirm('all')} data-testid="so-import-all"
                title={summary.blocking > 0 ? 'Available when every row is resolved' : undefined}><FileSpreadsheet /> Import All Products</Button>
            </>}
          </div>
        </DialogFooter>
        <ConfirmDialog open={confirm !== null} onOpenChange={(o) => { if (!o) setConfirm(null) }}
          title={`Add ${built.lines.length} product${built.lines.length === 1 ? '' : 's'} to the sales order?`}
          description={<span data-testid="so-import-confirm-text">Total quantity {totalQuantityLabel(built.lines)}.{built.combinedRows > 0 ? ` ${built.combinedRows} duplicate row(s) combined.` : ''}
            {summary.blocking > 0 ? ` ${summary.blocking} row(s) with problems are not imported.` : ''}
            {mode === 'replace' && context === 'form' && existingLineCount > 0 ? ` The ${existingLineCount} product line(s) already on the order will be removed.` : ''} Nothing is saved until you save the order.</span>}
          confirmLabel={mode === 'replace' && context === 'form' && existingLineCount > 0 ? 'Replace product lines' : 'Add products'}
          destructive={mode === 'replace' && context === 'form' && existingLineCount > 0} onConfirm={finish} />
      </DialogContent>
    </Dialog>
  )
}

/** Correct the EAN / SKU and search again, or pick the product with the product search. */
function RowEditor({ row, busy, onSearch, onPick, onClose }: {
  row: ImportRow; busy: boolean; onSearch: (ean: string, sku: string) => void; onPick: (productId: string) => void; onClose: () => void
}) {
  const [ean, setEan] = useState(row.ean)
  const [sku, setSku] = useState(row.sku)
  return (
    <div className="grid gap-3 lg:grid-cols-[1fr_1fr_auto_1.5fr_auto] lg:items-end">
      <div className="space-y-1"><Label htmlFor={`so-fix-ean-${row.key}`}>EAN / Barcode</Label><Input id={`so-fix-ean-${row.key}`} value={ean} maxLength={100} onChange={(e) => setEan(e.target.value)} /></div>
      <div className="space-y-1"><Label htmlFor={`so-fix-sku-${row.key}`}>SKU</Label><Input id={`so-fix-sku-${row.key}`} value={sku} maxLength={100} onChange={(e) => setSku(e.target.value)} /></div>
      <Button type="button" variant="outline" disabled={busy || (!ean.trim() && !sku.trim())} onClick={() => onSearch(ean, sku)} data-testid={`so-fix-search-${row.key}`}><Search /> Search again</Button>
      <div className="space-y-1"><Label htmlFor={`so-fix-pick-${row.key}`}>Or choose an existing product</Label><ProductPicker id={`so-fix-pick-${row.key}`} value={null} onChange={(p) => { if (p) onPick(p.product_id) }} /></div>
      <Button type="button" variant="ghost" onClick={onClose}>Close</Button>
    </div>
  )
}
