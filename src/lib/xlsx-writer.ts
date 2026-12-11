// Small styled .xlsx writer (SpreadsheetML in a ZIP; no dependency). The SheetJS community build used elsewhere writes no
// styles, frozen panes or conditional formatting; reports that need them use this. Text is always written as an inline
// string (never a formula), so user text such as "=HYPERLINK(...)" cannot run in Excel.
import { buildZip } from './zip.ts'

export type XStyle =
  | 'default' | 'title' | 'subtitle' | 'header' | 'text' | 'code' | 'qty' | 'money' | 'pct' | 'date' | 'datetime'
  | 'total_label' | 'total_qty' | 'total_money' | 'estimate' | 'muted'

export type XValue = string | number | boolean | null | undefined
/** `cur`: ISO currency of a money cell (its own number format with that currency's symbol; never assumed to be INR). */
export interface XCell { v: XValue; s?: XStyle; date?: boolean; cur?: string | null; sum?: string[] }
export type XRowCell = XValue | XCell

export interface XConditional {
  /** A1 range, e.g. "H6:H500". */
  range: string
  /** Formula relative to the range's first cell, e.g. "H6>0" or 'ISNUMBER(SEARCH("Estimate",B6))'. */
  formula: string
  style: 'bad' | 'warn' | 'good' | 'info'
}

export interface XSheet {
  name: string
  rows: XRowCell[][]
  /** Column widths (characters). */
  widths?: number[]
  /** Rows above this (0-based count) stay visible while scrolling. */
  freezeRows?: number
  /** Header row (0-based) and column count for the auto-filter. */
  autoFilter?: { headerRow: number; lastRow: number; columns: number }
  conditional?: XConditional[]
  landscape?: boolean
}

// Style indexes in styles.xml (cellXfs order).
const XF: Record<XStyle, number> = {
  default: 0, title: 1, subtitle: 2, header: 3, text: 4, code: 5, qty: 6, money: 7, pct: 8, date: 9, datetime: 10,
  total_label: 11, total_qty: 12, total_money: 13, estimate: 14, muted: 15,
}
const DXF = { bad: 0, warn: 1, good: 2, info: 3 } as const

const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<numFmts count="{{NUMFMT_COUNT}}">
<numFmt numFmtId="164" formatCode="#,##0.###"/>
<numFmt numFmtId="165" formatCode="#,##0.00;[Red]-#,##0.00"/>
<numFmt numFmtId="166" formatCode="0.0&quot;%&quot;"/>
<numFmt numFmtId="167" formatCode="dd-mmm-yyyy"/>
<numFmt numFmtId="168" formatCode="dd-mmm-yyyy hh:mm"/>
{{NUMFMTS}}</numFmts>
<fonts count="6">
<font><sz val="10"/><name val="Calibri"/><family val="2"/></font>
<font><b/><sz val="14"/><color rgb="FF1E3A5F"/><name val="Calibri"/><family val="2"/></font>
<font><sz val="9"/><color rgb="FF6B7280"/><name val="Calibri"/><family val="2"/></font>
<font><b/><sz val="10"/><color rgb="FFFFFFFF"/><name val="Calibri"/><family val="2"/></font>
<font><b/><sz val="10"/><name val="Calibri"/><family val="2"/></font>
<font><i/><sz val="10"/><color rgb="FF1D4ED8"/><name val="Calibri"/><family val="2"/></font>
</fonts>
<fills count="4">
<fill><patternFill patternType="none"/></fill>
<fill><patternFill patternType="gray125"/></fill>
<fill><patternFill patternType="solid"><fgColor rgb="FF1E3A5F"/><bgColor indexed="64"/></patternFill></fill>
<fill><patternFill patternType="solid"><fgColor rgb="FFF1F5F9"/><bgColor indexed="64"/></patternFill></fill>
</fills>
<borders count="2">
<border><left/><right/><top/><bottom/><diagonal/></border>
<border><left/><right/><top style="thin"><color rgb="FF94A3B8"/></top><bottom style="thin"><color rgb="FF94A3B8"/></bottom><diagonal/></border>
</borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="{{XF_COUNT}}">
<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>
<xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1"/>
<xf numFmtId="0" fontId="3" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf>
<xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>
<xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
<xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
<xf numFmtId="166" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
<xf numFmtId="167" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
<xf numFmtId="168" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
<xf numFmtId="0" fontId="4" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/>
<xf numFmtId="164" fontId="4" fillId="3" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1"/>
<xf numFmtId="165" fontId="4" fillId="3" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1"/>
<xf numFmtId="164" fontId="5" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1"/>
<xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1"/>
{{XFS}}</cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
<dxfs count="4">
<dxf><font><color rgb="FF9C0006"/></font><fill><patternFill><bgColor rgb="FFFFC7CE"/></patternFill></fill></dxf>
<dxf><font><color rgb="FF9C5700"/></font><fill><patternFill><bgColor rgb="FFFFEB9C"/></patternFill></fill></dxf>
<dxf><font><color rgb="FF006100"/></font><fill><patternFill><bgColor rgb="FFC6EFCE"/></patternFill></fill></dxf>
<dxf><font><i/><color rgb="FF1D4ED8"/></font></dxf>
</dxfs>
</styleSheet>`

/** The symbol Excel shows for a currency (₹, $, €; otherwise the ISO code). */
export function currencySymbol(code: string): string {
  try {
    return new Intl.NumberFormat('en-IN', { style: 'currency', currency: code }).formatToParts(0).find((p) => p.type === 'currency')?.value ?? code
  } catch {
    return code
  }
}

/** Money formats per currency, added to the stylesheet as needed. */
class CurrencyStyles {
  readonly codes: string[] = []
  index(code: string, total: boolean): number {
    let i = this.codes.indexOf(code)
    if (i < 0) { this.codes.push(code); i = this.codes.length - 1 }
    return 16 + i * 2 + (total ? 1 : 0)
  }
  styles(): string {
    const fmt = (c: string) => { const sym = xmlText(currencySymbol(c).replace(/"/g, '')); return `&quot;${sym}&quot;#,##0.00;[Red]-&quot;${sym}&quot;#,##0.00` }
    const numFmts = this.codes.map((c, i) => `<numFmt numFmtId="${169 + i}" formatCode="${fmt(c)}"/>`).join('\n')
    const xfs = this.codes.map((_, i) => `<xf numFmtId="${169 + i}" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>` +
      `<xf numFmtId="${169 + i}" fontId="4" fillId="3" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1"/>`).join('\n')
    // Function replacers: a "$" in a currency format must not be read as a replacement pattern.
    return STYLES.replace('{{NUMFMT_COUNT}}', () => String(5 + this.codes.length)).replace('{{NUMFMTS}}', () => (numFmts ? `${numFmts}\n` : ''))
      .replace('{{XF_COUNT}}', () => String(16 + this.codes.length * 2)).replace('{{XFS}}', () => (xfs ? `${xfs}\n` : ''))
  }
}

/** Removes characters XML 1.0 does not allow and escapes markup. */
export function xmlText(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

export function colName(i: number): string {
  let s = ''
  let n = i + 1
  while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26) }
  return s
}
export const cellRef = (row: number, col: number) => `${colName(col)}${row + 1}`

/** Excel serial date for a YYYY-MM-DD (or ISO date-time) string; null when not a date. */
export function excelDate(v: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(v)
  if (!m) return null
  const t = Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] ?? 0), +(m[5] ?? 0), +(m[6] ?? 0))
  return Number.isNaN(t) ? null : (t - Date.UTC(1899, 11, 30)) / 86_400_000
}

/** Excel sheet names: max 31 characters, no []:*?/\ , unique. */
export function sheetNames(names: string[]): string[] {
  const used = new Set<string>()
  return names.map((n) => {
    const base = (n.replace(/[[\]:*?/\\]/g, ' ').trim() || 'Sheet').slice(0, 31)
    let name = base
    for (let i = 2; used.has(name.toLowerCase()); i++) name = `${base.slice(0, 31 - String(i).length - 1)} ${i}`
    used.add(name.toLowerCase())
    return name
  })
}

function cellXml(r: number, c: number, raw: XRowCell, cur: CurrencyStyles): string {
  const cell: XCell = raw !== null && typeof raw === 'object' ? raw : { v: raw }
  const ref = cellRef(r, c)
  let style = cell.s ?? (typeof cell.v === 'number' ? 'qty' : 'default')
  const v = cell.v
  if (v === null || v === undefined || v === '') return style === 'default' ? '' : `<c r="${ref}" s="${XF[style]}"/>`
  if (typeof v === 'number' && Number.isFinite(v)) {
    const xf = cell.cur && (style === 'money' || style === 'total_money') ? cur.index(cell.cur, style === 'total_money') : XF[style]
    const ranges = cell.sum ?? []
    if (ranges.some((range) => !/^[A-Z]{1,3}[1-9]\d*(?::[A-Z]{1,3}[1-9]\d*)?$/.test(range))) throw new Error('Invalid workbook total range')
    const formula = ranges.length ? `<f>SUM(${ranges.join(',')})</f>` : ''
    return `<c r="${ref}" s="${xf}">${formula}<v>${v}</v></c>`
  }
  if (typeof v === 'boolean') return `<c r="${ref}" s="${XF[style]}" t="b"><v>${v ? 1 : 0}</v></c>`
  const text = String(v)
  if (cell.date || style === 'date' || style === 'datetime') {
    const serial = excelDate(text)
    if (serial !== null) {
      if (style !== 'datetime' && style !== 'date') style = text.length > 10 ? 'datetime' : 'date'
      return `<c r="${ref}" s="${XF[style]}"><v>${serial}</v></c>`
    }
  }
  return `<c r="${ref}" s="${XF[style]}" t="inlineStr"><is><t xml:space="preserve">${xmlText(text)}</t></is></c>`
}

function sheetXml(sh: XSheet, cur: CurrencyStyles): string {
  const out: string[] = ['<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">']
  const cols = Math.max(1, ...sh.rows.map((r) => r.length))
  out.push(`<dimension ref="A1:${cellRef(Math.max(sh.rows.length - 1, 0), cols - 1)}"/>`)
  if (sh.freezeRows && sh.freezeRows > 0) {
    out.push(`<sheetViews><sheetView workbookViewId="0"><pane ySplit="${sh.freezeRows}" topLeftCell="A${sh.freezeRows + 1}" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft"/></sheetView></sheetViews>`)
  }
  out.push('<sheetFormatPr defaultRowHeight="15"/>')
  if (sh.widths?.length) out.push(`<cols>${sh.widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${Math.max(4, Math.min(80, w))}" customWidth="1"/>`).join('')}</cols>`)
  out.push('<sheetData>')
  sh.rows.forEach((row, r) => {
    const cells = row.map((v, c) => cellXml(r, c, v, cur)).join('')
    out.push(`<row r="${r + 1}">${cells}</row>`)
  })
  out.push('</sheetData>')
  if (sh.autoFilter && sh.autoFilter.columns > 0) {
    out.push(`<autoFilter ref="${cellRef(sh.autoFilter.headerRow, 0)}:${cellRef(Math.max(sh.autoFilter.lastRow, sh.autoFilter.headerRow), sh.autoFilter.columns - 1)}"/>`)
  }
  let prio = 1
  for (const cf of sh.conditional ?? []) {
    out.push(`<conditionalFormatting sqref="${cf.range}"><cfRule type="expression" dxfId="${DXF[cf.style]}" priority="${prio++}"><formula>${xmlText(cf.formula)}</formula></cfRule></conditionalFormatting>`)
  }
  out.push('<pageMargins left="0.4" right="0.4" top="0.5" bottom="0.5" header="0.3" footer="0.3"/>')
  out.push(`<pageSetup orientation="${sh.landscape ? 'landscape' : 'portrait'}" fitToWidth="1" fitToHeight="0"/>`)
  out.push('</worksheet>')
  return out.join('')
}

export async function buildXlsx(sheets: XSheet[], meta: { title?: string; author?: string } = {}): Promise<Uint8Array> {
  const names = sheetNames(sheets.map((s) => s.name))
  const now = new Date().toISOString().replace(/\.\d+Z$/, 'Z')
  const filters = sheets.map((s, i) => (s.autoFilter ? `<definedName name="_xlnm._FilterDatabase" localSheetId="${i}" hidden="1">'${names[i].replace(/'/g, "''")}'!$A$${s.autoFilter.headerRow + 1}:$${colName(s.autoFilter.columns - 1)}$${Math.max(s.autoFilter.lastRow, s.autoFilter.headerRow) + 1}</definedName>` : '')).join('')
  const files = [
    { name: '[Content_Types].xml', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}</Types>` },
    { name: '_rels/.rels', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>` },
    { name: 'docProps/core.xml', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>${xmlText(meta.title ?? '')}</dc:title><dc:creator>${xmlText(meta.author ?? 'ALTON ERP')}</dc:creator><dcterms:created xsi:type="dcterms:W3CDTF">${now}</dcterms:created></cp:coreProperties>` },
    { name: 'xl/workbook.xml', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${names.map((n, i) => `<sheet name="${xmlText(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets>${filters ? `<definedNames>${filters}</definedNames>` : ''}</workbook>` },
    { name: 'xl/_rels/workbook.xml.rels', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>` },
  ]
  const cur = new CurrencyStyles()
  const sheetFiles = sheets.map((s, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: sheetXml(s, cur) }))
  files.push({ name: 'xl/styles.xml', data: cur.styles() }, ...sheetFiles)
  return buildZip(files)
}
