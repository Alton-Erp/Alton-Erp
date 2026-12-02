// Batch Product Master lookups for the sales order Excel import. Pure TypeScript (relative imports): the data
// access is passed in (src/services/so-excel-import.ts uses Supabase under the user's RLS), so the batching,
// chunking and failure handling can be unit-tested with Node.
import type { ImportRow, LookupState, ProductInfo } from './so-excel-import-model.ts'

export interface LookupDeps {
  /** Exact barcodes and case-insensitive SKUs in the user's company (public.check_product_identifiers). */
  checkIdentifiers: (skus: string[], barcodes: string[]) => Promise<{ kind: string; value: string; product_id: string }[]>
  /** Products with these EANs (EAN-8 / EAN-13 values only). */
  productsByEan: (eans: string[]) => Promise<ProductInfo[]>
  productsByIds: (ids: string[]) => Promise<ProductInfo[]>
  /** Available stock per product; may reject (e.g. no inventory access) — stock is then shown as unknown. */
  stockByIds: (ids: string[]) => Promise<{ product_id: string; available: number }[]>
}

export const LOOKUP_CHUNKS = { identifiers: 500, ean: 200, ids: 200 }
/** Requests in flight at once. */
const CONCURRENCY = 4

const chunks = <T,>(xs: T[], n: number) => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n))

async function pool<T>(tasks: (() => Promise<T>)[], onDone: () => void): Promise<T[]> {
  const out: T[] = new Array(tasks.length)
  let next = 0
  const worker = async () => {
    while (next < tasks.length) {
      const i = next++
      out[i] = await tasks[i]()
      onDone()
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, tasks.length) }, worker))
  return out
}

/** EAN column values: 8 or 13 digits (the products.ean check). Anything else is only compared with barcodes. */
const EAN_SHAPE = /^\d{8}$|^\d{13}$/

const addTo = (m: Map<string, string[]>, k: string, id: string) => { const v = m.get(k) ?? []; if (!v.includes(id)) m.set(k, [...v, id]) }

/** The identifiers of these rows still to search (blank and Excel-changed codes are never searched). */
export function pendingIdentifiers(rows: ImportRow[], state: LookupState) {
  const skus = new Set<string>()
  const codes = new Set<string>()
  for (const r of rows) {
    if (r.sku && !r.skuIssue && !state.searchedSkus.has(r.sku.toLowerCase())) skus.add(r.sku.toLowerCase())
    if (r.ean && !r.eanIssue && !state.searchedCodes.has(r.ean)) codes.add(r.ean)
  }
  return { skus: [...skus], codes: [...codes] }
}

/**
 * Searches the Product Master for the identifiers of these rows that were not searched yet, in batches
 * (never one request per row), and returns the merged state. Rejects when a lookup fails; the previous
 * state is untouched, so the user can retry.
 */
export async function lookupRows(rows: ImportRow[], state: LookupState, deps: LookupDeps, onProgress?: (done: number, total: number) => void): Promise<LookupState> {
  const { skus, codes } = pendingIdentifiers(rows, state)
  const next: LookupState = {
    bySku: new Map(state.bySku), byCode: new Map(state.byCode), products: new Map(state.products),
    searchedSkus: new Set(state.searchedSkus), searchedCodes: new Set(state.searchedCodes),
  }
  const n = LOOKUP_CHUNKS.identifiers
  const idTasks = Array.from({ length: Math.ceil(Math.max(skus.length, codes.length) / n) }, (_, i) => () => deps.checkIdentifiers(skus.slice(i * n, i * n + n), codes.slice(i * n, i * n + n)))
  const eans = codes.filter((c) => EAN_SHAPE.test(c))
  const eanTasks = chunks(eans, LOOKUP_CHUNKS.ean).map((c) => () => deps.productsByEan(c))
  let done = 0
  let total = idTasks.length + eanTasks.length
  const tick = () => onProgress?.(++done, total)
  onProgress?.(0, total)
  const [idResults, eanResults] = await Promise.all([pool(idTasks, tick), pool(eanTasks, tick)])
  const found = new Set<string>()
  for (const rowsOut of idResults) {
    for (const r of rowsOut) {
      found.add(r.product_id)
      if (r.kind === 'sku') addTo(next.bySku, r.value.toLowerCase(), r.product_id)
      else addTo(next.byCode, r.value, r.product_id)
    }
  }
  for (const list of eanResults) {
    for (const p of list) {
      next.products.set(p.id, p)
      if (p.ean) addTo(next.byCode, p.ean, p.id)
    }
  }
  const missing = [...found].filter((id) => !next.products.has(id))
  total += Math.ceil(missing.length / LOOKUP_CHUNKS.ids)
  await loadProducts(next, missing, deps, tick)
  for (const s of skus) next.searchedSkus.add(s)
  for (const c of codes) next.searchedCodes.add(c)
  onProgress?.(total, total)
  return next
}

/** Adds these products (e.g. one chosen with the product search) with their details and stock. */
export async function lookupProducts(ids: string[], state: LookupState, deps: LookupDeps): Promise<LookupState> {
  const next: LookupState = { ...state, products: new Map(state.products) }
  await loadProducts(next, ids.filter((id) => !next.products.has(id)), deps, () => {})
  return next
}

async function loadProducts(state: LookupState, ids: string[], deps: LookupDeps, tick: () => void) {
  const lists = await pool(chunks(ids, LOOKUP_CHUNKS.ids).map((c) => () => deps.productsByIds(c)), tick)
  for (const list of lists) for (const p of list) state.products.set(p.id, p)
  // Stock for the products without it. A failure here is not fatal: stock is shown as unknown.
  const need = [...state.products.values()].filter((p) => p.available === null).map((p) => p.id)
  try {
    const stock = await pool(chunks(need, LOOKUP_CHUNKS.ids).map((c) => () => deps.stockByIds(c)), () => {})
    const avail = new Map(stock.flat().map((s) => [s.product_id, Number(s.available)]))
    for (const id of need) {
      const p = state.products.get(id)!
      // Products with no stock rows have nothing available.
      state.products.set(id, { ...p, available: avail.get(id) ?? 0 })
    }
  } catch {
    /* stock unknown: no stock warnings */
  }
}
