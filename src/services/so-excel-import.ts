import type { LookupDeps } from '@/features/sales/so-excel-import-lookup'
import type { ProductInfo } from '@/features/sales/so-excel-import-model'
import { requireSupabase } from '@/lib/supabase'

/**
 * Data access for the sales order Excel import. Read-only, under the signed-in user's RLS (company scoping
 * and permissions are enforced by the database); identifiers travel as JSON arrays or PostgREST in-lists,
 * never as SQL. Nothing is written: the imported lines only fill the order form.
 */
const PRODUCT_COLUMNS = 'id, sku, product_name, description, ean, barcode, hsn_code, base_unit, selling_price, gst_rate, status, archived_at, track_batches, track_expiry'

interface ProductSelect {
  id: string; sku: string; product_name: string; description: string | null; ean: string | null; barcode: string | null; hsn_code: string | null
  base_unit: string; selling_price: number | null; gst_rate: number | null; status: string; archived_at: string | null; track_batches: boolean; track_expiry: boolean
}

const toInfo = (p: ProductSelect): ProductInfo => ({
  id: p.id, sku: p.sku, name: p.product_name, description: p.description, ean: p.ean, barcode: p.barcode, hsn: p.hsn_code, unit: p.base_unit,
  price: p.selling_price === null ? null : Number(p.selling_price), gstRate: p.gst_rate === null ? null : Number(p.gst_rate),
  active: p.status === 'ACTIVE', archived: p.archived_at !== null, available: null, trackBatches: p.track_batches, trackExpiry: p.track_expiry,
})

export const soImportLookupDeps: LookupDeps = {
  async checkIdentifiers(skus, barcodes) {
    const { data, error } = await requireSupabase().rpc('check_product_identifiers', { p_skus: skus, p_barcodes: barcodes })
    if (error) throw error
    return (data ?? []).map((r) => ({ kind: r.kind, value: r.value, product_id: r.product_id }))
  },
  async productsByEan(eans) {
    const { data, error } = await requireSupabase().from('products').select(PRODUCT_COLUMNS).in('ean', eans)
    if (error) throw error
    return ((data ?? []) as ProductSelect[]).map(toInfo)
  },
  async productsByIds(ids) {
    const { data, error } = await requireSupabase().from('products').select(PRODUCT_COLUMNS).in('id', ids)
    if (error) throw error
    return ((data ?? []) as ProductSelect[]).map(toInfo)
  },
  async stockByIds(ids) {
    const { data, error } = await requireSupabase().from('inventory_product_stock').select('product_id, available').in('product_id', ids)
    if (error) throw error
    return (data ?? []).map((r) => ({ product_id: r.product_id as string, available: Number(r.available) }))
  },
}
