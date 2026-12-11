// Small PDF report writer (no dependency): headings, key/value blocks, wrapped tables with headers repeated on every page,
// portrait or landscape pages, "Page x of y", a logo (JPEG) and a running header.
//
// Text: with embedded TrueType fonts (Noto Sans, public/fonts, SIL Open Font License) every character the font has is
// real, searchable text (Identity-H, subset, ToUnicode) – Latin, Greek, Cyrillic, ₹ and other currency symbols. Text in
// scripts the font does not have (e.g. Devanagari, which also needs shaping) is drawn by the browser (`rasterizer`) and
// embedded as an image, so it is never replaced. Without embedded fonts the standard Helvetica (WinAnsi) is used.
import { TrueTypeFont } from './ttf-subset.ts'
import { deflateZlib } from './zip.ts'

// Helvetica / Helvetica-Bold advance widths (1/1000 em) for 32..126.
const W_REG = [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
  1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
  333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584]
const W_BOLD = [278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611,
  975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556,
  333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611, 611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584]

// Unicode -> WinAnsi (0x80-0x9F block).
const WIN: Record<number, number> = {
  0x20ac: 0x80, 0x201a: 0x82, 0x192: 0x83, 0x201e: 0x84, 0x2026: 0x85, 0x2020: 0x86, 0x2021: 0x87, 0x2c6: 0x88, 0x2030: 0x89, 0x160: 0x8a, 0x2039: 0x8b,
  0x152: 0x8c, 0x17d: 0x8e, 0x2018: 0x91, 0x2019: 0x92, 0x201c: 0x93, 0x201d: 0x94, 0x2022: 0x95, 0x2013: 0x96, 0x2014: 0x97, 0x2dc: 0x98, 0x2122: 0x99,
  0x161: 0x9a, 0x203a: 0x9b, 0x153: 0x9c, 0x17e: 0x9e, 0x178: 0x9f,
}

/** Text as WinAnsi codes for the standard fonts ("₹" becomes "Rs."; other characters they cannot show "?"). */
export function winAnsi(text: string): number[] {
  const out: number[] = []
  for (const ch of text.replace(/₹\s?/g, 'Rs. ').replace(/[→]/g, '->').replace(/[ ]/g, ' ')) {
    const c = ch.codePointAt(0)!
    if (c === 9 || c === 10 || c === 13) out.push(32)
    else if (c >= 32 && c <= 126) out.push(c)
    else if (c >= 0xa0 && c <= 0xff) out.push(c)
    else if (WIN[c] !== undefined) out.push(WIN[c])
    else out.push(63)
  }
  return out
}
function stdWidth(code: number, bold: boolean): number {
  if (code >= 32 && code <= 126) return (bold ? W_BOLD : W_REG)[code - 32]
  if (code === 0x97) return 1000
  return 556
}
/** Width of text in the standard Helvetica fonts. */
export function textWidth(text: string, size: number, bold = false): number {
  return winAnsi(text).reduce((s, c) => s + stdWidth(c, bold), 0) * size / 1000
}

export type Measure = (text: string, size: number, bold: boolean) => number

/** Splits text into lines no wider than `width` (words first; very long words by characters). */
export function wrapText(text: string, width: number, size: number, bold = false, maxLines = 6, measure: Measure = textWidth): string[] {
  const lines: string[] = []
  for (const para of String(text).split(/\r?\n/)) {
    let cur = ''
    for (const word of para.split(/\s+/).filter(Boolean)) {
      const next = cur ? `${cur} ${word}` : word
      if (measure(next, size, bold) <= width) { cur = next; continue }
      if (cur) lines.push(cur)
      cur = ''
      let w = word
      while (measure(w, size, bold) > width && [...w].length > 1) {
        const chars = [...w]
        let n = chars.length - 1
        while (n > 1 && measure(chars.slice(0, n).join(''), size, bold) > width) n--
        lines.push(chars.slice(0, n).join(''))
        w = chars.slice(n).join('')
      }
      cur = w
    }
    lines.push(cur)
  }
  if (lines.length > maxLines) {
    const kept = lines.slice(0, maxLines)
    let last = kept[maxLines - 1]
    while (last.length > 1 && measure(`${last}…`, size, bold) > width) last = last.slice(0, -1)
    kept[maxLines - 1] = `${last}…`
    return kept
  }
  return lines
}

const escStd = (codes: number[]) => {
  let s = ''
  for (const c of codes) {
    if (c === 40 || c === 41 || c === 92) s += `\\${String.fromCharCode(c)}`
    else if (c < 32 || c > 126) s += `\\${c.toString(8).padStart(3, '0')}`
    else s += String.fromCharCode(c)
  }
  return s
}
const f2 = (n: number) => (Math.round(n * 100) / 100).toString()

/** Draws text the embedded font cannot (browser canvas). Colors 0..1. */
export interface TextRasterizer {
  measure(text: string, size: number, bold: boolean): number
  render(text: string, size: number, bold: boolean, color: [number, number, number]): { width: number; height: number; rgb: Uint8Array; alpha: Uint8Array; widthPt: number; heightPt: number; descentPt: number }
}

export interface PdfFonts { regular: Uint8Array; bold: Uint8Array }

/** One embedded TrueType face: glyph use is recorded for the subset, widths and ToUnicode. */
class EmbeddedFace {
  readonly font: TrueTypeFont
  readonly used = new Map<number, string>()
  constructor(bytes: Uint8Array) { this.font = new TrueTypeFont(bytes) }
  width(text: string, size: number): number {
    let w = 0
    for (const ch of text) w += this.font.advance(this.font.glyph(ch.codePointAt(0)!))
    return (w * size) / 1000
  }
  encode(text: string): string {
    let hex = ''
    for (const ch of text.replace(/[\t\r\n ]/g, ' ')) {
      const gid = this.font.glyph(ch.codePointAt(0)!)
      if (!this.used.has(gid)) this.used.set(gid, ch)
      hex += gid.toString(16).padStart(4, '0')
    }
    return `<${hex}>`
  }
}

export type PdfColumn = { label: string; weight?: number; align?: 'left' | 'right' | 'center' }
export type PdfRowStyle = 'shortage' | 'estimate' | 'total' | 'warning' | null
export interface PdfTable {
  title?: string
  note?: string
  columns: PdfColumn[]
  rows: string[][]
  rowStyles?: PdfRowStyle[]
  /** Landscape pages for this table (wide tables). */
  landscape?: boolean
  fontSize?: number
  /** Compact, ruled columns for the shop-floor layout. */
  grid?: boolean
}

interface Page { landscape: boolean; ops: string[] }
interface RasterImage { name: string; width: number; height: number; rgb: Uint8Array; alpha: Uint8Array }

const BRAND = '0.118 0.227 0.373'
const FILL: Record<Exclude<PdfRowStyle, null>, string> = { shortage: '1 0.9 0.9', estimate: '0.93 0.95 1', total: '0.94 0.95 0.97', warning: '1 0.97 0.86' }
const rgbOf = (s: string): [number, number, number] => s.split(' ').map(Number) as [number, number, number]

export interface PdfReportOptions {
  title: string
  subtitle?: string
  generatedAt: string
  logo?: { data: Uint8Array; width: number; height: number } | null
  footer?: string
  fonts?: PdfFonts | null
  rasterizer?: TextRasterizer | null
  shopFloor?: boolean
}

export class PdfReport {
  private pages: Page[] = []
  private y = 0
  private get margin() { return this.opts.shopFloor ? 4.5 : 36 }
  private get headerH() { return this.opts.shopFloor ? 9 : 46 }
  private get footerH() { return this.opts.shopFloor ? 9 : 26 }
  private readonly opts: PdfReportOptions
  private readonly faces: [EmbeddedFace, EmbeddedFace] | null
  private readonly images: RasterImage[] = []
  private readonly imageCache = new Map<string, RasterImage & { widthPt: number; heightPt: number; descentPt: number }>()
  /** Characters neither the font nor a rasterizer could draw (shown as the font's missing-glyph box). */
  readonly undrawable = new Set<string>()

  constructor(opts: PdfReportOptions) {
    this.opts = opts
    this.faces = opts.fonts ? [new EmbeddedFace(opts.fonts.regular), new EmbeddedFace(opts.fonts.bold)] : null
  }

  /** Width of text as it will be drawn. */
  readonly measure: Measure = (text, size, bold) => {
    if (!this.faces) return textWidth(text, size, bold)
    const face = this.faces[bold ? 1 : 0]
    if (face.font.covers(text) || !this.opts.rasterizer) return face.width(text, size)
    return this.opts.rasterizer.measure(text, size, bold)
  }

  private get page(): Page { return this.pages[this.pages.length - 1] }
  private size(landscape: boolean) {
    if (this.opts.shopFloor) return landscape ? { w: 841.92, h: 595.32 } : { w: 595.32, h: 841.92 }
    return landscape ? { w: 842, h: 595 } : { w: 595, h: 842 }
  }
  private get pw() { return this.size(this.pages.length ? this.page.landscape : false).w }
  private get ph() { return this.size(this.pages.length ? this.page.landscape : false).h }
  private get contentW() { return this.pw - 2 * this.margin }

  newPage(landscape = this.pages.length ? this.page.landscape : false): void {
    this.pages.push({ landscape, ops: [] })
    this.y = this.ph - this.margin - this.headerH
  }
  private ensure(height: number, landscape?: boolean) {
    if (!this.pages.length || (landscape !== undefined && landscape !== this.page.landscape)) { this.newPage(landscape ?? false); return true }
    if (this.y - height < this.margin + this.footerH) { this.newPage(); return true }
    return false
  }

  /** Text drawing operators for one line at (x, baseline y). */
  private textOps(x: number, y: number, s: string, size: number, bold = false, color = '0 0 0'): string {
    if (!this.faces) return `BT ${color} rg /${bold ? 'F2' : 'F1'} ${f2(size)} Tf ${f2(x)} ${f2(y)} Td (${escStd(winAnsi(s))}) Tj ET`
    const face = this.faces[bold ? 1 : 0]
    if (face.font.covers(s) || !this.opts.rasterizer) {
      if (!face.font.covers(s)) for (const ch of s) if (!face.font.glyph(ch.codePointAt(0)!) && ch.codePointAt(0)! >= 32) this.undrawable.add(ch)
      return `BT ${color} rg /${bold ? 'F2' : 'F1'} ${f2(size)} Tf ${f2(x)} ${f2(y)} Td ${face.encode(s)} Tj ET`
    }
    const key = `${bold ? 'b' : 'r'}|${size}|${color}|${s}`
    let img = this.imageCache.get(key)
    if (!img) {
      const r = this.opts.rasterizer.render(s, size, bold, rgbOf(color))
      img = { name: `Tx${this.images.length + 1}`, width: r.width, height: r.height, rgb: r.rgb, alpha: r.alpha, widthPt: r.widthPt, heightPt: r.heightPt, descentPt: r.descentPt }
      this.images.push(img)
      this.imageCache.set(key, img)
    }
    return `q ${f2(img.widthPt)} 0 0 ${f2(img.heightPt)} ${f2(x)} ${f2(y - img.descentPt)} cm /${img.name} Do Q`
  }
  private text(x: number, y: number, s: string, size: number, bold = false, color = '0 0 0') {
    this.page.ops.push(this.textOps(x, y, s, size, bold, color))
  }
  private rect(x: number, y: number, w: number, h: number, fill: string) {
    this.page.ops.push(`${fill} rg ${f2(x)} ${f2(y)} ${f2(w)} ${f2(h)} re f`)
  }
  private line(x1: number, y1: number, x2: number, y2: number, gray = 0.75) {
    this.page.ops.push(`${gray} G 0.4 w ${f2(x1)} ${f2(y1)} m ${f2(x2)} ${f2(y2)} l S`)
  }

  heading(text: string, landscape?: boolean) {
    this.ensure(30, landscape)
    this.y -= 18
    this.text(this.margin, this.y, text, 12, true, BRAND)
    this.y -= 6
    this.line(this.margin, this.y, this.margin + this.contentW, this.y, 0.6)
    this.y -= 8
  }
  paragraph(text: string, size = 8.5, color = '0.25 0.25 0.25') {
    this.ensure(0)
    for (const l of wrapText(text, this.contentW, size, false, 40, this.measure)) {
      this.ensure(size + 3)
      this.y -= size + 3
      this.text(this.margin, this.y, l, size, false, color)
    }
    this.y -= 4
  }
  keyValues(pairs: [string, string][], columns = 3) {
    this.ensure(0)
    const colW = this.contentW / columns
    for (let i = 0; i < pairs.length; i += columns) {
      const chunk = pairs.slice(i, i + columns)
      const wrapped = chunk.map(([, v]) => wrapText(v || '—', colW - 8, 8.5, true, 3, this.measure))
      const h = 11 + Math.max(...wrapped.map((w) => w.length)) * 10
      this.ensure(h)
      chunk.forEach(([k], j) => {
        const x = this.margin + j * colW
        this.text(x, this.y - 9, k, 7, false, '0.42 0.45 0.5')
        wrapped[j].forEach((l, li) => this.text(x, this.y - 19 - li * 10, l, 8.5, true))
      })
      this.y -= h + 4
    }
  }
  /** A horizontal progress bar (0-100). */
  progress(label: string, pct: number | null) {
    this.ensure(22)
    this.y -= 12
    this.text(this.margin, this.y, label, 8.5, true)
    const x = this.margin + 190
    const w = this.contentW - 240
    this.rect(x, this.y - 2, w, 9, '0.9 0.91 0.93')
    if (pct !== null) this.rect(x, this.y - 2, (w * Math.max(0, Math.min(100, pct))) / 100, 9, '0.13 0.55 0.33')
    this.text(x + w + 8, this.y, pct === null ? '—' : `${pct.toFixed(1)}%`, 8.5, true)
    this.y -= 8
  }

  /**
   * Column widths: each column at least as wide as the longest word of its heading (so headings never break inside a
   * word), the rest shared by weight. The font is made smaller (down to 5.5 pt) until the headings fit.
   */
  private layout(t: PdfTable, start: number): { size: number; widths: number[] } {
    const pad = t.grid ? 2 : 2.5
    const weights = t.columns.map((c) => c.weight ?? 1)
    if (this.opts.shopFloor) return { size: start, widths: weights.map((w) => this.contentW * w / weights.reduce((sum, item) => sum + item, 0)) }
    for (let size = start; ; size = Math.round((size - 0.3) * 10) / 10) {
      const mins = t.columns.map((c) => Math.max(...c.label.split(/\s+/).map((w) => this.measure(w, size, true))) + 2 * pad + 1)
      const minSum = mins.reduce((s, m) => s + m, 0)
      if (minSum <= this.contentW || size <= 5.5) {
        const widths = weights.map((w) => (this.contentW * w) / weights.reduce((s, x) => s + x, 0))
        // Raise narrow columns to their minimum, taking the difference from the others in proportion.
        for (let k = 0; k < 6; k++) {
          const deficit = widths.reduce((s, w, i) => s + Math.max(0, mins[i] - w), 0)
          if (deficit <= 0.01) break
          const spare = widths.reduce((s, w, i) => s + Math.max(0, w - mins[i]), 0)
          for (let i = 0; i < widths.length; i++) {
            if (widths[i] < mins[i]) widths[i] = mins[i]
            else if (spare > 0) widths[i] -= (deficit * (widths[i] - mins[i])) / spare
          }
        }
        return { size, widths }
      }
    }
  }

  table(t: PdfTable) {
    const pad = this.opts.shopFloor ? 1 : 2.5
    if (t.title) this.heading(t.title, t.landscape ?? false)
    else this.ensure(40, t.landscape ?? false)
    if (t.note) this.paragraph(t.note, 7.5, '0.35 0.35 0.45')
    const { size, widths } = this.layout(t, t.fontSize ?? (t.columns.length > 14 ? 6.6 : t.columns.length > 9 ? 7.2 : 7.8))
    const lead = this.opts.shopFloor ? 10.68 : size + 2.2
    const verticalPad = this.opts.shopFloor ? 0 : pad
    const headLines = t.columns.map((c, i) => c.label.split("\n").flatMap((part) => wrapText(part, widths[i] - 2 * pad, size, true, t.grid ? 24 : 5, this.measure)))
    const headH = Math.max(...headLines.map((l) => l.length)) * lead + 2 * verticalPad
    const drawHeader = () => {
      this.rect(this.margin, this.y - headH, this.contentW, headH, t.grid ? '0.91 0.91 0.91' : BRAND)
      let x = this.margin
      t.columns.forEach((c, i) => {
        headLines[i].forEach((l, li) => {
          const tw = this.measure(l, size, true)
          const tx = c.align === 'right' ? x + widths[i] - pad - tw : c.align === 'center' ? x + (widths[i] - tw) / 2 : x + pad
          this.text(tx, this.y - pad - size - li * lead + 1, l, size, true, t.grid ? '0 0 0' : '1 1 1')
        })
        if (t.grid) this.line(x, this.y, x, this.y - headH, 0.45)
        x += widths[i]
      })
      if (t.grid) this.line(x, this.y, x, this.y - headH, 0.45)
      this.y -= headH
    }
    this.ensure(headH + lead * 2)
    drawHeader()
    if (!t.rows.length) {
      this.y -= lead + 4
      this.text(this.margin + pad, this.y, 'No records.', size, false, '0.45 0.45 0.45')
      this.y -= 6
      return
    }
    t.rows.forEach((row, ri) => {
      const style = t.rowStyles?.[ri] ?? null
      const cells = t.columns.map((_, i) => wrapText(row[i] ?? '', widths[i] - 2 * pad, size, style === 'total', this.opts.shopFloor ? Infinity : t.grid ? 40 : 6, this.measure))
      const h = Math.max(...cells.map((l) => l.length)) * lead + 2 * verticalPad
      if (this.ensure(h)) drawHeader()
      if (style) this.rect(this.margin, this.y - h, this.contentW, h, FILL[style])
      else if (!t.grid && ri % 2 === 1) this.rect(this.margin, this.y - h, this.contentW, h, '0.975 0.98 0.985')
      let x = this.margin
      t.columns.forEach((c, i) => {
        cells[i].forEach((l, li) => {
          const tw = this.measure(l, size, style === 'total')
          const tx = c.align === 'right' ? x + widths[i] - pad - tw : c.align === 'center' ? x + (widths[i] - tw) / 2 : x + pad
          this.text(tx, this.y - pad - size - li * lead + 1, l, size, style === 'total', style === 'shortage' ? '0.6 0 0' : style === 'estimate' ? '0.11 0.31 0.85' : '0.1 0.1 0.1')
        })
        if (t.grid) this.line(x, this.y, x, this.y - h, 0.55)
        x += widths[i]
      })
      if (t.grid) this.line(x, this.y, x, this.y - h, 0.55)
      this.y -= h
      this.line(this.margin, this.y, this.margin + this.contentW, this.y, 0.85)
    })
    this.y -= 10
  }

  async build(): Promise<Uint8Array> {
    if (!this.pages.length) this.newPage()
    const n = this.pages.length
    // Running header and footer on every page.
    this.pages.forEach((p, i) => {
      const { w, h } = this.size(p.landscape)
      const ops: string[] = []
      const t = (x: number, y: number, s: string, size: number, bold = false, color = '0 0 0') => ops.push(this.textOps(x, y, s, size, bold, color))
      if (this.opts.shopFloor) {
        t(this.margin, 5.5, [this.opts.title, this.opts.subtitle, this.opts.generatedAt].filter(Boolean).join(' · '), 6)
        const page = 'Page ' + (i + 1) + ' of ' + n
        t(w - this.margin - this.measure(page, 6, false), 5.5, page, 6)
        p.ops.unshift(...ops)
        return
      }
      let tx = this.margin + 62
      if (this.opts.logo) {
        const lh = 22
        const lw = (this.opts.logo.width / this.opts.logo.height) * lh
        ops.push(`q ${f2(lw)} 0 0 ${f2(lh)} ${this.margin} ${f2(h - this.margin - lh)} cm /Im1 Do Q`)
        tx = this.margin + lw + 10
      } else {
        t(this.margin, h - this.margin - 14, 'ALTON', 16, true, BRAND)
      }
      t(tx, h - this.margin - 9, this.opts.title, 11, true, BRAND)
      if (this.opts.subtitle) t(tx, h - this.margin - 20, this.opts.subtitle, 7.5, false, '0.4 0.4 0.45')
      ops.push(`0.6 G 0.6 w ${this.margin} ${f2(h - this.margin - 30)} m ${f2(w - this.margin)} ${f2(h - this.margin - 30)} l S`)
      t(this.margin, this.margin - 14, `${this.opts.footer ?? 'ALTON ERP'} · Generated ${this.opts.generatedAt}`, 7, false, '0.45 0.45 0.45')
      const pg = `Page ${i + 1} of ${n}`
      t(w - this.margin - this.measure(pg, 7, false), this.margin - 14, pg, 7, false, '0.45 0.45 0.45')
      p.ops.unshift(...ops)
    })

    const enc = new TextEncoder()
    const parts: Uint8Array[] = []
    const offsets: number[] = []
    let len = 0
    let nextId = 1
    const alloc = () => nextId++
    const push = (b: Uint8Array | string) => { const u = typeof b === 'string' ? enc.encode(b) : b; parts.push(u); len += u.length }
    const bodies = new Map<number, (Uint8Array | string)[]>()
    const obj = (id: number, body: (Uint8Array | string)[]) => bodies.set(id, body)
    const stream = async (dict: string, data: Uint8Array, alreadyFiltered = false) => {
      const z = alreadyFiltered ? null : await deflateZlib(data)
      const s = z ?? data
      return [`<< ${dict} /Length ${s.length}${z ? ' /Filter /FlateDecode' : ''} >>\nstream\n`, s, '\nendstream']
    }

    const catalogId = alloc()
    const pagesId = alloc()
    const fontIds = [alloc(), alloc()]
    const logoId = this.opts.logo ? alloc() : 0
    const imageIds = this.images.map(() => [alloc(), alloc()])
    const pageIds = this.pages.map(() => [alloc(), alloc()])

    obj(catalogId, [`<< /Type /Catalog /Pages ${pagesId} 0 R >>`])
    obj(pagesId, [`<< /Type /Pages /Kids [${pageIds.map(([id]) => `${id} 0 R`).join(' ')}] /Count ${n} >>`])
    if (!this.faces) {
      obj(fontIds[0], ['<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'])
      obj(fontIds[1], ['<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>'])
    } else {
      for (let k = 0; k < 2; k++) {
        const face = this.faces[k]
        const f = face.font
        const sc = (v: number) => Math.round((v * 1000) / f.unitsPerEm)
        const name = `${k ? 'BLTONB' : 'ALTONA'}+${f.postscriptName}`
        const [cidId, descId, fileId, uniId] = [alloc(), alloc(), alloc(), alloc()]
        const gids = [...face.used.keys()].sort((a, b) => a - b)
        const w = gids.map((g) => `${g} [${f.advance(g)}]`).join(' ')
        const sub = f.subset(new Set(gids))
        obj(fontIds[k], [`<< /Type /Font /Subtype /Type0 /BaseFont /${name} /Encoding /Identity-H /DescendantFonts [${cidId} 0 R] /ToUnicode ${uniId} 0 R >>`])
        obj(cidId, [`<< /Type /Font /Subtype /CIDFontType2 /BaseFont /${name} /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor ${descId} 0 R /DW 600 /W [${w}] /CIDToGIDMap /Identity >>`])
        obj(descId, [`<< /Type /FontDescriptor /FontName /${name} /Flags 32 /FontBBox [${f.bbox.map(sc).join(' ')}] /ItalicAngle 0 /Ascent ${sc(f.ascent)} /Descent ${sc(f.descent)} /CapHeight ${sc(f.capHeight)} /StemV ${k ? 120 : 80} /FontFile2 ${fileId} 0 R >>`])
        obj(fileId, await stream(`/Length1 ${sub.length}`, sub))
        const cmapLines = gids.map((g) => {
          const hex = [...face.used.get(g)!].flatMap((c) => {
            const cp = c.codePointAt(0)!
            return cp > 0xffff ? [0xd800 + ((cp - 0x10000) >> 10), 0xdc00 + ((cp - 0x10000) & 0x3ff)] : [cp]
          }).map((u) => u.toString(16).padStart(4, '0')).join('')
          return `<${g.toString(16).padStart(4, '0')}> <${hex}>`
        })
        const chunks: string[] = []
        for (let i = 0; i < cmapLines.length; i += 100) chunks.push(`${Math.min(100, cmapLines.length - i)} beginbfchar\n${cmapLines.slice(i, i + 100).join('\n')}\nendbfchar`)
        const cmap = `/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n${chunks.join('\n')}\nendcmap\nCMapName currentdict /CMap defineresource pop\nend\nend`
        obj(uniId, await stream('', enc.encode(cmap)))
      }
    }
    if (this.opts.logo) {
      const l = this.opts.logo
      obj(logoId, await stream(`/Type /XObject /Subtype /Image /Width ${l.width} /Height ${l.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode`, l.data, true))
    }
    for (let i = 0; i < this.images.length; i++) {
      const im = this.images[i]
      const [imgId, maskId] = imageIds[i]
      obj(maskId, await stream(`/Type /XObject /Subtype /Image /Width ${im.width} /Height ${im.height} /ColorSpace /DeviceGray /BitsPerComponent 8`, im.alpha))
      obj(imgId, await stream(`/Type /XObject /Subtype /Image /Width ${im.width} /Height ${im.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /SMask ${maskId} 0 R`, im.rgb))
    }
    const xobjects = [logoId ? `/Im1 ${logoId} 0 R` : '', ...this.images.map((im, i) => `/${im.name} ${imageIds[i][0]} 0 R`)].filter(Boolean).join(' ')
    for (let i = 0; i < this.pages.length; i++) {
      const p = this.pages[i]
      const { w, h } = this.size(p.landscape)
      const [pageId, contentId] = pageIds[i]
      obj(pageId, [`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${w} ${h}] /Resources << /Font << /F1 ${fontIds[0]} 0 R /F2 ${fontIds[1]} 0 R >>${xobjects ? ` /XObject << ${xobjects} >>` : ''} >> /Contents ${contentId} 0 R >>`])
      obj(contentId, await stream('', enc.encode(p.ops.join('\n'))))
    }

    push(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a, 0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]))
    for (let id = 1; id < nextId; id++) {
      offsets[id] = len
      push(`${id} 0 obj\n`)
      for (const b of bodies.get(id) ?? ['null']) push(b)
      push('\nendobj\n')
    }
    const xref = len
    push(`xref\n0 ${nextId}\n0000000000 65535 f \n`)
    for (let id = 1; id < nextId; id++) push(`${String(offsets[id]).padStart(10, '0')} 00000 n \n`)
    const title = this.faces ? `<FEFF${[...this.opts.title].map((c) => c.charCodeAt(0).toString(16).padStart(4, '0')).join('')}>` : `(${escStd(winAnsi(this.opts.title))})`
    push(`trailer\n<< /Size ${nextId} /Root ${catalogId} 0 R /Info << /Title ${title} /Producer (ALTON ERP) >> >>\nstartxref\n${xref}\n%%EOF\n`)
    const out = new Uint8Array(len)
    let o = 0
    for (const b of parts) { out.set(b, o); o += b.length }
    return out
  }
}
