// Sales order expiry: the order is valid throughout its expiry date (Asia/Kolkata) and its outstanding quantity is cancelled
// automatically by the server from midnight of the next day (pg_cron, every 15 minutes). This file only decides how that is
// shown and filtered; every rule is enforced in the database (migration 20261231091600).

import type { Tone } from '@/config/status'

export const EXPIRY_HELP = 'Outstanding order quantities will automatically be cancelled after the expiry date.'
export const AUTO_CANCEL_REASON = 'Sales Order Expired – Automatically Cancelled by System'
/** Orders expiring within this many days are shown as "Expiring soon" (the first reminder is sent 7 days before). */
export const EXPIRING_SOON_DAYS = 7

const IST = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' })

/** Today's date in India, YYYY-MM-DD (the calendar the expiry date is defined in, whatever the browser's time zone). */
export function istToday(now: Date = new Date()): string {
  return IST.format(now)
}

const ISO = /^\d{4}-\d{2}-\d{2}$/
const utc = (d: string) => Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10)))

/** Whole days from `from` to `to` (both YYYY-MM-DD). */
export function daysBetween(from: string, to: string): number {
  return Math.round((utc(to) - utc(from)) / 86_400_000)
}

export function addDays(date: string, days: number): string {
  return new Date(utc(date) + days * 86_400_000).toISOString().slice(0, 10)
}

/** Why an expiry date cannot be saved (null = fine). Blank is fine: the order never expires. */
export function expiryDateError(orderDate: string | null | undefined, expiry: string | null | undefined): string | null {
  const e = (expiry ?? '').trim()
  if (!e) return null
  if (!ISO.test(e) || Number.isNaN(utc(e)) || new Date(utc(e)).toISOString().slice(0, 10) !== e) return 'Enter a valid expiry date.'
  if (orderDate && ISO.test(orderDate) && e < orderDate) return 'The expiry date cannot be before the order date.'
  return null
}

export type ExpiryState = 'NONE' | 'ACTIVE' | 'SOON' | 'TODAY' | 'EXPIRED' | 'AUTO_CANCELLED' | 'REVIEW' | 'CLOSED'

export interface ExpiryFields {
  expiry_date: string | null
  order_status: string
  cancellation_source?: string | null
  expiry_review_reason?: string | null
}

/** The expiry badge of an order. */
export function expiryState(o: ExpiryFields, today: string): ExpiryState {
  if (o.cancellation_source === 'AUTO_EXPIRY') return 'AUTO_CANCELLED'
  if (!o.expiry_date) return 'NONE'
  if (o.order_status === 'CANCELLED' || o.order_status === 'FULFILLED') return 'CLOSED'
  if (o.expiry_review_reason) return 'REVIEW'
  const days = daysBetween(today, o.expiry_date)
  if (days < 0) return 'EXPIRED'
  if (days === 0) return 'TODAY'
  if (days <= EXPIRING_SOON_DAYS) return 'SOON'
  return 'ACTIVE'
}

export const EXPIRY_STATE_LABELS: Record<ExpiryState, string> = {
  NONE: 'No expiry',
  ACTIVE: 'Active',
  SOON: 'Expiring soon',
  TODAY: 'Expires today',
  EXPIRED: 'Expired',
  AUTO_CANCELLED: 'Auto cancelled',
  REVIEW: 'Expired – requires review',
  CLOSED: 'Closed',
}

export const EXPIRY_STATE_TONES: Record<ExpiryState, Tone> = {
  NONE: 'neutral',
  ACTIVE: 'success',
  SOON: 'warning',
  TODAY: 'warning',
  EXPIRED: 'danger',
  AUTO_CANCELLED: 'info',
  REVIEW: 'danger',
  CLOSED: 'neutral',
}

/** A short "in 3 days" / "2 days ago" for an expiry date. */
export function expiryRelative(expiry: string, today: string): string {
  const d = daysBetween(today, expiry)
  if (d === 0) return 'today'
  if (d === 1) return 'tomorrow'
  if (d === -1) return 'yesterday'
  return d > 0 ? `in ${d} days` : `${-d} days ago`
}

export type ExpiryFilter = 'all' | 'today' | 'within3' | 'within7' | 'expired' | 'auto' | 'review' | 'none' | 'po_expired' | 'po_within7'

export const EXPIRY_FILTER_LABELS: Record<ExpiryFilter, string> = {
  all: 'Any expiry',
  today: 'Expiring today',
  within3: 'Expiring within 3 days',
  within7: 'Expiring within 7 days',
  expired: 'Expired (pending cancellation)',
  auto: 'Auto-cancelled',
  review: 'Expired – requires review',
  none: 'No expiry date',
  po_expired: 'Customer PO expired',
  po_within7: 'Customer PO expiring within 7 days',
}

/** Filters that only make sense across every order status (the status tab is switched to All for them). */
export const EXPIRY_FILTERS_ALL_STATUSES: ExpiryFilter[] = ['auto']

export type Condition =
  | { op: 'eq' | 'gte' | 'lte' | 'lt'; column: string; value: string }
  | { op: 'is_null'; column: string }
  | { op: 'not_null'; column: string }
  | { op: 'not_in'; column: string; values: readonly string[] }

const OPEN: Condition = { op: 'not_in', column: 'order_status', values: ['CANCELLED', 'FULFILLED'] }

/** Query conditions on sales_order_list for an expiry filter and an optional expiry date range. */
export function expiryConditions(filter: ExpiryFilter, today: string, range: { from?: string | null; to?: string | null } = {}): Condition[] {
  const c: Condition[] = []
  switch (filter) {
    case 'today': c.push({ op: 'eq', column: 'expiry_date', value: today }, OPEN); break
    case 'within3': c.push({ op: 'gte', column: 'expiry_date', value: today }, { op: 'lte', column: 'expiry_date', value: addDays(today, 3) }, OPEN); break
    case 'within7': c.push({ op: 'gte', column: 'expiry_date', value: today }, { op: 'lte', column: 'expiry_date', value: addDays(today, 7) }, OPEN); break
    case 'expired': c.push({ op: 'lt', column: 'expiry_date', value: today }, OPEN); break
    case 'auto': c.push({ op: 'eq', column: 'cancellation_source', value: 'AUTO_EXPIRY' }); break
    case 'review': c.push({ op: 'not_null', column: 'expiry_review_reason' }, OPEN); break
    case 'none': c.push({ op: 'is_null', column: 'expiry_date' }); break
    // Customer PO expiry: information only (open orders whose customer PO has expired or expires soon).
    case 'po_expired': c.push({ op: 'lt', column: 'customer_po_expiry_date', value: today }, OPEN); break
    case 'po_within7': c.push({ op: 'gte', column: 'customer_po_expiry_date', value: today }, { op: 'lte', column: 'customer_po_expiry_date', value: addDays(today, 7) }, OPEN); break
    default: break
  }
  if (range.from && ISO.test(range.from)) c.push({ op: 'gte', column: 'expiry_date', value: range.from })
  if (range.to && ISO.test(range.to)) c.push({ op: 'lte', column: 'expiry_date', value: range.to })
  return c
}

export type OrderSort = 'order_date' | 'expiry_asc' | 'expiry_desc'
