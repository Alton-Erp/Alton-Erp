// TrueType reading and subsetting for PDF embedding (no dependency). Glyph ids are kept (unused glyphs are emptied), so the
// PDF can use Identity-H encoding with CIDToGIDMap /Identity. Composite glyphs keep the glyphs they are built from.

const u16 = (d: DataView, o: number) => d.getUint16(o)
const i16 = (d: DataView, o: number) => d.getInt16(o)
const u32 = (d: DataView, o: number) => d.getUint32(o)

export class TrueTypeFont {
  readonly bytes: Uint8Array
  readonly unitsPerEm: number
  readonly numGlyphs: number
  readonly ascent: number
  readonly descent: number
  readonly capHeight: number
  readonly bbox: [number, number, number, number]
  readonly postscriptName: string
  private readonly view: DataView
  private readonly tables = new Map<string, { offset: number; length: number }>()
  private readonly advances: Uint16Array
  private readonly cmap = new Map<number, number>()
  private readonly locaLong: boolean

  constructor(bytes: Uint8Array) {
    this.bytes = bytes
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const d = this.view
    const tag = u32(d, 0)
    if (tag !== 0x00010000 && tag !== 0x74727565) throw new Error('Not a TrueType font')
    const n = u16(d, 4)
    for (let i = 0; i < n; i++) {
      const r = 12 + i * 16
      const name = String.fromCharCode(d.getUint8(r), d.getUint8(r + 1), d.getUint8(r + 2), d.getUint8(r + 3))
      this.tables.set(name, { offset: u32(d, r + 8), length: u32(d, r + 12) })
    }
    const head = this.table('head')
    this.unitsPerEm = u16(d, head + 18)
    this.bbox = [i16(d, head + 36), i16(d, head + 38), i16(d, head + 40), i16(d, head + 42)]
    this.locaLong = i16(d, head + 50) === 1
    this.numGlyphs = u16(d, this.table('maxp') + 4)
    const hhea = this.table('hhea')
    this.ascent = i16(d, hhea + 4)
    this.descent = i16(d, hhea + 6)
    const os2 = this.tables.get('OS/2')
    this.capHeight = os2 && os2.length >= 90 ? i16(d, os2.offset + 88) : Math.round(this.ascent * 0.7)
    const nh = u16(d, hhea + 34)
    const hmtx = this.table('hmtx')
    this.advances = new Uint16Array(this.numGlyphs)
    let last = 0
    for (let g = 0; g < this.numGlyphs; g++) {
      if (g < nh) last = u16(d, hmtx + g * 4)
      this.advances[g] = last
    }
    this.readCmap()
    this.postscriptName = this.readName(6) ?? 'EmbeddedFont'
  }

  private table(name: string): number {
    const t = this.tables.get(name)
    if (!t) throw new Error(`Font table ${name} missing`)
    return t.offset
  }

  private readName(id: number): string | null {
    const t = this.tables.get('name')
    if (!t) return null
    const d = this.view
    const count = u16(d, t.offset + 2)
    const strOff = t.offset + u16(d, t.offset + 4)
    for (let i = 0; i < count; i++) {
      const r = t.offset + 6 + i * 12
      if (u16(d, r + 6) !== id) continue
      const platform = u16(d, r)
      const len = u16(d, r + 8)
      const off = strOff + u16(d, r + 10)
      let s = ''
      if (platform === 3 || platform === 0) for (let k = 0; k < len; k += 2) s += String.fromCharCode(u16(d, off + k))
      else for (let k = 0; k < len; k++) s += String.fromCharCode(d.getUint8(off + k))
      const clean = s.replace(/[^A-Za-z0-9-]/g, '')
      if (clean) return clean
    }
    return null
  }

  private readCmap() {
    const d = this.view
    const base = this.table('cmap')
    const n = u16(d, base + 2)
    let best = -1
    let bestFormat = 0
    for (let i = 0; i < n; i++) {
      const r = base + 4 + i * 8
      const platform = u16(d, r)
      const enc = u16(d, r + 2)
      const off = base + u32(d, r + 4)
      const format = u16(d, off)
      if (platform === 3 && enc === 10 && format === 12) { best = off; bestFormat = 12; break }
      if (((platform === 3 && enc === 1) || platform === 0) && format === 4 && bestFormat !== 12) { best = off; bestFormat = 4 }
    }
    if (best < 0) return
    if (bestFormat === 12) {
      const groups = u32(d, best + 12)
      for (let g = 0; g < groups; g++) {
        const r = best + 16 + g * 12
        const start = u32(d, r)
        const end = u32(d, r + 4)
        const gid = u32(d, r + 8)
        for (let c = start; c <= end && c - start < 0x10000; c++) this.cmap.set(c, gid + (c - start))
      }
      return
    }
    const segX2 = u16(d, best + 6)
    const ends = best + 14
    const starts = ends + segX2 + 2
    const deltas = starts + segX2
    const ranges = deltas + segX2
    for (let s = 0; s < segX2 / 2; s++) {
      const end = u16(d, ends + s * 2)
      const start = u16(d, starts + s * 2)
      const delta = i16(d, deltas + s * 2)
      const rangeOff = u16(d, ranges + s * 2)
      for (let c = start; c <= end && c !== 0xffff; c++) {
        let gid: number
        if (rangeOff === 0) gid = (c + delta) & 0xffff
        else {
          const at = ranges + s * 2 + rangeOff + (c - start) * 2
          gid = u16(d, at)
          if (gid !== 0) gid = (gid + delta) & 0xffff
        }
        if (gid) this.cmap.set(c, gid)
      }
    }
  }

  glyph(codePoint: number): number { return this.cmap.get(codePoint) ?? 0 }
  /** Advance width in 1/1000 em. */
  advance(gid: number): number { return Math.round(((this.advances[gid] ?? 0) * 1000) / this.unitsPerEm) }
  covers(text: string): boolean {
    for (const ch of text) { const c = ch.codePointAt(0)!; if (c >= 32 && !this.cmap.has(c) && c !== 0xa0) return false }
    return true
  }

  private glyphRange(gid: number): [number, number] {
    const d = this.view
    const loca = this.table('loca')
    const a = this.locaLong ? u32(d, loca + gid * 4) : u16(d, loca + gid * 2) * 2
    const b = this.locaLong ? u32(d, loca + gid * 4 + 4) : u16(d, loca + gid * 2 + 2) * 2
    return [a, b]
  }

  /** A font file with only these glyphs (plus the glyphs composites use and glyph 0); glyph ids unchanged. */
  subset(used: Set<number>): Uint8Array {
    const d = this.view
    const glyf = this.table('glyf')
    const keep = new Set<number>([0, ...used])
    const queue = [...keep]
    while (queue.length) {
      const g = queue.pop()!
      const [a, b] = this.glyphRange(g)
      if (b <= a || i16(d, glyf + a) >= 0) continue
      let p = glyf + a + 10
      for (;;) {
        const flags = u16(d, p)
        const comp = u16(d, p + 2)
        if (!keep.has(comp)) { keep.add(comp); queue.push(comp) }
        p += 4 + (flags & 0x0001 ? 4 : 2) + (flags & 0x0008 ? 2 : flags & 0x0040 ? 4 : flags & 0x0080 ? 8 : 0)
        if (!(flags & 0x0020)) break
      }
    }
    // New glyf / loca (long offsets).
    const parts: Uint8Array[] = []
    const loca = new DataView(new ArrayBuffer((this.numGlyphs + 1) * 4))
    let off = 0
    for (let g = 0; g < this.numGlyphs; g++) {
      loca.setUint32(g * 4, off)
      if (!keep.has(g)) continue
      const [a, b] = this.glyphRange(g)
      if (b <= a) continue
      const len = b - a
      const padded = (len + 3) & ~3
      const buf = new Uint8Array(padded)
      buf.set(this.bytes.subarray(glyf + a, glyf + b))
      parts.push(buf)
      off += padded
    }
    loca.setUint32(this.numGlyphs * 4, off)
    const glyfData = new Uint8Array(off)
    let q = 0
    for (const p of parts) { glyfData.set(p, q); q += p.length }
    const copy = (name: string) => { const t = this.tables.get(name); return t ? this.bytes.slice(t.offset, t.offset + t.length) : null }
    const head = copy('head')!
    new DataView(head.buffer).setInt16(50, 1) // indexToLocFormat = long
    new DataView(head.buffer).setUint32(8, 0) // checkSumAdjustment, set below
    const out = new Map<string, Uint8Array>()
    for (const name of ['OS/2', 'cmap', 'cvt ', 'fpgm', 'hhea', 'hmtx', 'maxp', 'prep']) { const t = copy(name); if (t) out.set(name, t) }
    out.set('head', head)
    out.set('glyf', glyfData)
    out.set('loca', new Uint8Array(loca.buffer))
    return assemble(out)
  }
}

function checksum(b: Uint8Array): number {
  const padded = new Uint8Array((b.length + 3) & ~3)
  padded.set(b)
  const d = new DataView(padded.buffer)
  let sum = 0
  for (let i = 0; i < padded.length; i += 4) sum = (sum + d.getUint32(i)) >>> 0
  return sum
}

function assemble(tables: Map<string, Uint8Array>): Uint8Array {
  const names = [...tables.keys()].sort()
  const n = names.length
  let pow = 1
  let log = 0
  while (pow * 2 <= n) { pow *= 2; log++ }
  const headerLen = 12 + n * 16
  let total = headerLen
  for (const name of names) total += (tables.get(name)!.length + 3) & ~3
  const out = new Uint8Array(total)
  const d = new DataView(out.buffer)
  d.setUint32(0, 0x00010000)
  d.setUint16(4, n)
  d.setUint16(6, pow * 16)
  d.setUint16(8, log)
  d.setUint16(10, n * 16 - pow * 16)
  let off = headerLen
  let headOffset = 0
  names.forEach((name, i) => {
    const t = tables.get(name)!
    const r = 12 + i * 16
    for (let k = 0; k < 4; k++) d.setUint8(r + k, name.charCodeAt(k))
    d.setUint32(r + 4, checksum(t))
    d.setUint32(r + 8, off)
    d.setUint32(r + 12, t.length)
    out.set(t, off)
    if (name === 'head') headOffset = off
    off += (t.length + 3) & ~3
  })
  d.setUint32(headOffset + 8, (0xb1b0afba - checksum(out)) >>> 0)
  return out
}
