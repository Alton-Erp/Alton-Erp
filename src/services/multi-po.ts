import type { SupabaseClient } from '@supabase/supabase-js'
import { requireSupabase } from '@/lib/supabase'
import type { MultiPoRow } from '@/features/sales/multi-po-import'
import type { FulfilmentData } from '@/features/sales/fulfilment/fulfilment-model'

export async function planningRpc<T>(name: string, args: Record<string, unknown>): Promise<T> {
  const client: SupabaseClient = requireSupabase()
  const result = await client.rpc(name, args)
  if (result.error) throw result.error
  return result.data as T
}

export interface PoPreviewLine {
  source_key: string
  source: MultiPoRow
  product_id: string | null
  sku: string | null
  product_name: string | null
  line_id: string | null
  ordered: number | null
  cancelled: number | null
  dispatched: number | null
  finished_reserved: number
  materials_reserved: number
  open_production: number
  previous_accepted: number | null
  previous_outstanding: number | null
  outstanding_quantity: number | null
  effective_quantity: number | null
  destination_changed: boolean
  mapping_candidates: { id: string; sku: string; ean: string | null; product_name: string; collection: string | null; category: ProductionCategory }[]
  errors: string[]
}
export interface PoPreview {
  po: string
  sales_order_id: string | null
  warehouse_id: string | null
  revision: number
  fingerprint: string
  rows: PoPreviewLine[]
  missing: PoPreviewLine[]
  errors: string[]
  blocked: boolean
  identical: boolean
}
export interface PoApplied {
  status: string; sales_order_id: string | null; revision: number
  committed_rows?: number; deferred_rows?: number; excluded_rows?: number
}
export interface ConsolidatedPlan {
  token: string
  rows: { line: string; po: string | null; sales_order_number: string; sku: string; unit: string; warehouse: string; warehouse_code: string; open: number; reserved: number; allocated: number; stock: number; quantity: number }[]
}
export interface ConsolidatedResult {
  status: 'RECONFIRM' | 'APPLIED'
  plan: ConsolidatedPlan
  orders: { production_order_number: string }[]
}
export const previewMultiPo = (customer: string, po: string, rows: MultiPoRow[]) =>
  planningRpc<PoPreview>('sales_multi_po_preview', { p_customer: customer, p_po: po, p_rows: rows })

export const fetchProductionFulfilment = (ids: string[]) =>
  planningRpc<FulfilmentData>('sales_order_fulfilment_data', { p_so_ids: ids })

export const PRODUCTION_BATCH_ACTIONS = {
  APPROVE: 'Approve', RESERVE: 'Reserve materials', RESERVE_AVAILABLE: 'Reserve available materials',
  RELEASE: 'Release reservations', START: 'Start production', HOLD: 'Put on hold', RESUME: 'Resume',
  RECALCULATE: 'Recalculate materials', COMPLETE: 'Complete with actual output',
  CANCEL: 'Cancel production', RELEASE_CANCEL: 'Release and cancel',
} as const
export type ProductionBatchAction = keyof typeof PRODUCTION_BATCH_ACTIONS
export interface BatchImpact {
  id: string
  number?: string
  status?: string
  quantity?: number
  unit?: string
  completed?: number
  materials?: { unit: string; issued: number; reserved: number }[]
  allocations?: { sales_order_id: string; line_id: string; quantity: number; finished_reserved: number }[]
  posted_issue?: boolean
  posted_output?: boolean
  eligible: boolean
  reason: string | null
  version?: string
}
export interface BatchResult { id: string; status: 'SUCCEEDED' | 'FAILED' | 'BLOCKED'; reason?: string }
export const previewProductionBatch = (ids: string[], action: ProductionBatchAction) =>
  planningRpc<BatchImpact[]>('production_batch_preview', { p_ids: ids, p_action: action })

export const CATEGORIES = { MANUFACTURING: 'Manufacturing', ASSEMBLING: 'Assembling', OUTSOURCING: 'Outsourcing', TRADING: 'Direct purchase / trading', UNCLASSIFIED: 'Unclassified' } as const
export type ProductionCategory = keyof typeof CATEGORIES
export const BASIS = { outstanding: 'Customer outstanding', open: 'ERP open fulfilment', net: 'Uncovered ERP demand', accepted: 'Accepted', ready: 'Ready to dispatch', cancelled: 'Cancelled' } as const
export type QuantityBasis = keyof typeof BASIS
export interface ProductionDemand {
  line_id: string
  sales_order_id: string
  po: string
  product_id: string
  sku: string
  product_name: string
  ean: string | null
  unit: string
  collection: string | null
  category: ProductionCategory
  open: number
  accepted: number
  outstanding: number | null
  ready: number
  net: number
  cancelled: number
  dispatched: number
  review_required?: boolean
  revision: number | null
  destination: string | null
}
export interface ReportHistory { id: string; revision: number; created_at: string; created_by: string | null }
export interface ReportChange { line_id: string; po: string; sku: string; previous: number | null; updated: number | null; previous_cancelled: number | null; updated_cancelled: number | null }
export interface ProductionSnapshot extends ReportHistory { basis: QuantityBasis; rows: ProductionDemand[]; changes: ReportChange[] }
export interface ReportState { current: ProductionDemand[]; basis: QuantityBasis; stale: boolean; latest_id: string | null; history: ReportHistory[] }
