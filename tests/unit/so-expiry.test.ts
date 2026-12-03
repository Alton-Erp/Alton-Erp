// Sales order expiry: India date, validation, badge states, list filters and the wiring of the form, list, order and
// cancellation pages. The rules themselves are enforced in the database (npm run test:db:so-expiry).
// Run: npm run test:unit
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'

import {
  AUTO_CANCEL_REASON, EXPIRY_FILTER_LABELS, EXPIRY_HELP, EXPIRY_STATE_LABELS, addDays, daysBetween, expiryConditions, expiryDateError, expiryRelative,
  expiryState, istToday,
} from '../../src/features/sales/so-expiry-model.ts'

const src = (p: string) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8')

describe('India date (Asia/Kolkata)', () => {
  it('uses the Indian calendar day, not UTC or the browser time zone', () => {
    assert.equal(istToday(new Date('2026-12-03T18:29:59Z')), '2026-12-03') // 23:59:59 IST
    assert.equal(istToday(new Date('2026-12-03T18:30:00Z')), '2026-12-04') // 00:00:00 IST next day
    assert.equal(istToday(new Date('2026-12-31T20:00:00Z')), '2027-01-01')
  })
  it('date arithmetic across months and years', () => {
    assert.equal(addDays('2026-12-30', 3), '2027-01-02')
    assert.equal(addDays('2028-02-28', 1), '2028-02-29')
    assert.equal(daysBetween('2026-12-03', '2026-12-10'), 7)
    assert.equal(daysBetween('2026-12-03', '2026-12-01'), -2)
  })
})

describe('expiry date validation', () => {
  it('blank means no expiry', () => {
    assert.equal(expiryDateError('2026-12-03', ''), null)
    assert.equal(expiryDateError('2026-12-03', null), null)
  })
  it('same day or later is fine', () => {
    assert.equal(expiryDateError('2026-12-03', '2026-12-03'), null)
    assert.equal(expiryDateError('2026-12-03', '2027-01-15'), null)
  })
  it('before the order date is rejected', () => {
    assert.equal(expiryDateError('2026-12-03', '2026-12-02'), 'The expiry date cannot be before the order date.')
  })
  it('invalid dates are rejected', () => {
    assert.equal(expiryDateError('2026-12-03', '2026-02-30'), 'Enter a valid expiry date.')
    assert.equal(expiryDateError('2026-12-03', '03/12/2026'), 'Enter a valid expiry date.')
  })
})

describe('expiry badge', () => {
  const today = '2026-12-03'
  const o = (expiry_date: string | null, extra: Record<string, unknown> = {}) => ({ expiry_date, order_status: 'CONFIRMED', ...extra })
  it('every state', () => {
    assert.equal(expiryState(o(null), today), 'NONE')
    assert.equal(expiryState(o('2026-12-20'), today), 'ACTIVE')
    assert.equal(expiryState(o('2026-12-10'), today), 'SOON')
    assert.equal(expiryState(o('2026-12-04'), today), 'SOON')
    assert.equal(expiryState(o('2026-12-03'), today), 'TODAY')
    assert.equal(expiryState(o('2026-12-02'), today), 'EXPIRED')
    assert.equal(expiryState(o('2026-12-02', { expiry_review_reason: 'Picking / packing in progress' }), today), 'REVIEW')
    assert.equal(expiryState(o('2026-12-02', { order_status: 'CANCELLED', cancellation_source: 'AUTO_EXPIRY' }), today), 'AUTO_CANCELLED')
    assert.equal(expiryState(o('2026-12-02', { order_status: 'CANCELLED', cancellation_source: 'MANUAL' }), today), 'CLOSED')
    assert.equal(expiryState(o('2026-12-20', { order_status: 'FULFILLED' }), today), 'CLOSED')
  })
  it('labels as specified', () => {
    assert.deepEqual([EXPIRY_STATE_LABELS.NONE, EXPIRY_STATE_LABELS.ACTIVE, EXPIRY_STATE_LABELS.SOON, EXPIRY_STATE_LABELS.TODAY, EXPIRY_STATE_LABELS.EXPIRED,
      EXPIRY_STATE_LABELS.AUTO_CANCELLED, EXPIRY_STATE_LABELS.REVIEW],
    ['No expiry', 'Active', 'Expiring soon', 'Expires today', 'Expired', 'Auto cancelled', 'Expired – requires review'])
  })
  it('relative text', () => {
    assert.equal(expiryRelative('2026-12-03', today), 'today')
    assert.equal(expiryRelative('2026-12-04', today), 'tomorrow')
    assert.equal(expiryRelative('2026-12-06', today), 'in 3 days')
    assert.equal(expiryRelative('2026-12-01', today), '2 days ago')
  })
})

describe('list filters', () => {
  const today = '2026-12-03'
  const open = { op: 'not_in', column: 'order_status', values: ['CANCELLED', 'FULFILLED'] }
  it('one filter per requirement', () => {
    assert.deepEqual(Object.keys(EXPIRY_FILTER_LABELS), ['all', 'today', 'within3', 'within7', 'expired', 'auto', 'review', 'none', 'po_expired', 'po_within7'])
    assert.deepEqual(expiryConditions('all', today), [])
    assert.deepEqual(expiryConditions('today', today), [{ op: 'eq', column: 'expiry_date', value: today }, open])
    assert.deepEqual(expiryConditions('within3', today), [{ op: 'gte', column: 'expiry_date', value: today }, { op: 'lte', column: 'expiry_date', value: '2026-12-06' }, open])
    assert.deepEqual(expiryConditions('within7', today), [{ op: 'gte', column: 'expiry_date', value: today }, { op: 'lte', column: 'expiry_date', value: '2026-12-10' }, open])
    assert.deepEqual(expiryConditions('expired', today), [{ op: 'lt', column: 'expiry_date', value: today }, open])
    assert.deepEqual(expiryConditions('auto', today), [{ op: 'eq', column: 'cancellation_source', value: 'AUTO_EXPIRY' }])
    assert.deepEqual(expiryConditions('review', today), [{ op: 'not_null', column: 'expiry_review_reason' }, open])
    assert.deepEqual(expiryConditions('none', today), [{ op: 'is_null', column: 'expiry_date' }])
  })
  it('date range combines with a filter; invalid range values are ignored', () => {
    assert.deepEqual(expiryConditions('all', today, { from: '2026-12-01', to: '2026-12-31' }),
      [{ op: 'gte', column: 'expiry_date', value: '2026-12-01' }, { op: 'lte', column: 'expiry_date', value: '2026-12-31' }])
    assert.deepEqual(expiryConditions('all', today, { from: 'x', to: '' }), [])
  })
})

describe('wiring', () => {
  it('the order form sends expiry_date and shows the helper text', () => {
    const page = src('src/pages/sales/sales-order-entry-page.tsx')
    assert.match(page, /expiry_date: \(h\.expiry_date \?\? ''\)\.trim\(\) \|\| null/)
    assert.match(page, /data-testid="so-expiry-date"/)
    assert.match(page, /EXPIRY_HELP/)
    assert.match(page, /expiryDateError\(h\.order_date, h\.expiry_date\)/)
    assert.equal(EXPIRY_HELP, 'Outstanding order quantities will automatically be cancelled after the expiry date.')
  })
  it('the list page has the column, filter, range and sort; the service applies them in the database', () => {
    const page = src('src/pages/sales/sales-orders-page.tsx')
    for (const t of ['so-expiry-cell', 'so-expiry-filter', 'Expiry from', 'Expiry to', 'so-sort', 'so-list-import-excel']) assert.ok(page.includes(t), t)
    const svc = src('src/services/sales.ts')
    assert.match(svc, /expiryConditions\(filters\.expiry \?\? 'all', istToday\(\)/)
    assert.match(svc, /order\('expiry_date'/)
    assert.match(svc, /sales_order_expiry_overview/)
  })
  it('the order and cancellation pages show expiry information', () => {
    assert.match(src('src/pages/sales/sales-order-v2-page.tsx'), /data-testid="so-expiry"/)
    assert.match(src('src/pages/sales/cancellation-page.tsx'), /<ExpiredOrdersCard/)
  })
  it('the reason matches the database', () => {
    assert.equal(AUTO_CANCEL_REASON, 'Sales Order Expired – Automatically Cancelled by System')
    assert.ok(src('supabase/migrations/20261231091600_sales_order_expiry.sql').includes(`'${AUTO_CANCEL_REASON}'`))
  })
  it('no service-role key or direct cancellation from the browser', () => {
    for (const f of ['src/features/sales/so-expiry-model.ts', 'src/features/sales/expired-orders-card.tsx', 'src/services/sales.ts']) {
      const s = src(f)
      assert.ok(!/service_role|SERVICE_ROLE/.test(s), f)
      assert.ok(!/so_expiry_process|so_cancel_apply/.test(s), f)
    }
  })
})
