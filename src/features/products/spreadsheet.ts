// SheetJS wrapper. The library is loaded on demand (dynamic import) so it is
// not part of the main bundle. Uses SheetJS 0.20.3 from the official CDN
// (the npm-registry 0.18.x line has unpatched vulnerabilities).

export interface ParsedWorkbook {
  sheetNames: string[]
  /**
   * Rows of a sheet as trimmed strings (formatted cell text). Index i is
   * spreadsheet row i + 1: blank rows and rows above the data are kept so row
   * numbers in errors match what the user sees in Excel.
   */
  rows: (sheetName: string) => string[][]
}


export async function parseWorkbook(data: ArrayBuffer): Promise<ParsedWorkbook> {
  const XLSX = await import('xlsx')
  // cellFormula/cellHTML off: formulas are not evaluated, only cached values read.
  const workbook = XLSX.read(data, { type: 'array', cellFormula: false, cellHTML: false, cellDates: true })
  return {
    sheetNames: workbook.SheetNames,
    rows: (sheetName) => {
      const sheet = workbook.Sheets[sheetName]
      if (!sheet || !sheet['!ref']) return []
      // Render real date cells as ISO (yyyy-mm-dd) instead of their locale
      // display format (e.g. US "12/5/26"), which would be ambiguous.
      const pad = (n: number) => String(n).padStart(2, '0')
      for (const address of Object.keys(sheet)) {
        if (address.startsWith('!')) continue
        const cell = sheet[address] as { t?: string; v?: unknown; z?: unknown; w?: string }
        if (cell.t === 'd' && cell.v instanceof Date) {
          cell.w = `${cell.v.getFullYear()}-${pad(cell.v.getMonth() + 1)}-${pad(cell.v.getDate())}`
        } else if (cell.t === 'n' && typeof cell.z === 'string' && typeof cell.v === 'number' && XLSX.SSF.is_date(cell.z)) {
          const d = XLSX.SSF.parse_date_code(cell.v)
          if (d) cell.w = `${d.y}-${pad(d.m)}-${pad(d.d)}`
        }
      }
      // Read from A1 so array index == spreadsheet row - 1, keeping blank rows.
      const used = XLSX.utils.decode_range(sheet['!ref'])
      const raw = XLSX.utils.sheet_to_json<unknown[]>(sheet, {
        header: 1,
        raw: false,
        defval: '',
        blankrows: true,
        range: { s: { r: 0, c: 0 }, e: used.e },
      })
      return raw.map((row) => row.map((value) => (value === null || value === undefined ? '' : String(value).trim())))
    },
  }
}

export type CellValue = string | number | null

/** Prevents spreadsheet formula injection when a CSV is opened in Excel. */
function csvSafe(value: CellValue): string {
  if (value === null) return ''
  let text = String(value)
  if (typeof value === 'string' && /^[=+\-@\t\r]/.test(text)) text = `'${text}`
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

export function toCsv(rows: CellValue[][]): string {
  return rows.map((row) => row.map(csvSafe).join(',')).join('\r\n')
}

function download(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = fileName
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

/** One cell with its stored value: numbers stay numbers (so a 13-digit code is not read as "8.90123E+12"). */
export interface RawCell {
  text: string
  value: string | number | boolean | null
}

export interface WorkbookCells {
  sheetNames: string[]
  /** Rows of a sheet; index i is spreadsheet row i + 1 (blank rows kept, so row numbers match Excel). */
  cells: (sheetName: string) => RawCell[][]
}

/** Columns read per sheet (anything further right is ignored). */
const MAX_READ_COLUMNS = 200

/**
 * Reads a workbook keeping each cell's stored value. CSV files are read as plain text (no number or date
 * conversion, so "00123" stays "00123"). Formulas are never evaluated (only cached values are read) and
 * macros are never run.
 */
export async function parseWorkbookCells(data: ArrayBuffer, opts: { csv: boolean }): Promise<WorkbookCells> {
  const XLSX = await import('xlsx')
  const workbook = opts.csv
    ? XLSX.read(new TextDecoder('utf-8').decode(data).replace(/^﻿/, ''), { type: 'string', raw: true, cellFormula: false, cellHTML: false })
    : XLSX.read(data, { type: 'array', cellFormula: false, cellHTML: false, cellDates: true })
  const pad = (n: number) => String(n).padStart(2, '0')
  const toCell = (cell: { t?: string; v?: unknown; w?: string } | undefined): RawCell => {
    if (!cell || cell.v === undefined || cell.v === null) return { text: cell?.w ?? '', value: null }
    if (cell.t === 'd' && cell.v instanceof Date) {
      const iso = `${cell.v.getFullYear()}-${pad(cell.v.getMonth() + 1)}-${pad(cell.v.getDate())}`
      return { text: iso, value: iso }
    }
    if (cell.t === 'e') return { text: cell.w ?? '#ERROR', value: null }
    if (typeof cell.v === 'number' || typeof cell.v === 'boolean') return { text: cell.w ?? String(cell.v), value: cell.v }
    return { text: String(cell.v), value: String(cell.v) }
  }
  return {
    sheetNames: workbook.SheetNames,
    cells: (sheetName) => {
      const sheet = workbook.Sheets[sheetName]
      if (!sheet) return []
      // Only the cells that exist (a sheet formatted down to row 1,048,576 is not walked row by row).
      const rows: RawCell[][] = []
      for (const address of Object.keys(sheet)) {
        if (address.startsWith('!')) continue
        const { r, c } = XLSX.utils.decode_cell(address)
        if (c >= MAX_READ_COLUMNS) continue
        ;(rows[r] ??= [])[c] = toCell(sheet[address] as { t?: string; v?: unknown; w?: string })
      }
      for (let r = 0; r < rows.length; r++) {
        const row = rows[r] ?? []
        for (let c = 0; c < row.length; c++) if (!row[c]) row[c] = { text: '', value: null }
        rows[r] = row
      }
      return rows
    },
  }
}

export async function downloadSheets(
  sheets: { name: string; rows: CellValue[][]; textColumns?: number[]; columnWidths?: number[] }[],
  fileName: string,
  format: 'xlsx' | 'csv',
): Promise<void> {
  if (format === 'csv') {
    // UTF-8 BOM so Excel shows ₹ and non-ASCII names correctly.
    download(new Blob(['﻿' + toCsv(sheets[0]?.rows ?? [])], { type: 'text/csv;charset=utf-8' }), `${fileName}.csv`)
    return
  }
  const XLSX = await import('xlsx')
  const workbook = XLSX.utils.book_new()
  for (const sheet of sheets) {
    // Strings are written as text cells, never as formulas.
    const ws = XLSX.utils.aoa_to_sheet(sheet.rows)
    if (sheet.textColumns?.length) {
      // Text format ("@") on these columns, including the empty rows below the data, so values typed into
      // the template later (EAN / SKU codes) keep their leading zeros and are not shown as 8.9E+12.
      const last = Math.max(sheet.rows.length, 1000)
      for (const c of sheet.textColumns) {
        for (let r = 1; r < last; r++) {
          const addr = XLSX.utils.encode_cell({ r, c })
          const cell = ws[addr] as { t: string; v: unknown; z?: string } | undefined
          if (cell) { cell.t = 's'; cell.v = String(cell.v ?? ''); cell.z = '@' } else ws[addr] = { t: 's', v: '', z: '@' }
        }
      }
      const range = XLSX.utils.decode_range(ws['!ref'] ?? 'A1')
      range.e.r = Math.max(range.e.r, last - 1)
      ws['!ref'] = XLSX.utils.encode_range(range)
    }
    if (sheet.columnWidths) ws['!cols'] = sheet.columnWidths.map((wch) => ({ wch }))
    XLSX.utils.book_append_sheet(workbook, ws, sheet.name.slice(0, 31))
  }
  const data = XLSX.write(workbook, { bookType: 'xlsx', type: 'array' }) as ArrayBuffer
  download(new Blob([data], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), `${fileName}.xlsx`)
}
