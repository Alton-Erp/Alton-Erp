import assert from 'node:assert/strict'
import { test } from 'node:test'

import { handle } from '../../supabase/functions/tally-ingest/handler.ts'

const secret = 'a'.repeat(64)
const run = '00000000-0000-4000-8000-000000000001'
const begin = { action: 'begin', run, payload: { coverage_end: '2027-03-31' } }
const request = (body: string, token = secret) => new Request('https://example.test/functions/v1/tally-ingest', {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-tally-connector-token': token },
  body,
})

test('Tally ingest authenticates and validates before invoking the database', async () => {
  let calls = 0
  const ingest = async () => {
    calls++
    return { data: { status: 'running' }, error: null }
  }
  assert.equal((await handle(request(JSON.stringify(begin), 'b'.repeat(64)), secret, ingest)).status, 401)
  assert.equal((await handle(request(JSON.stringify(begin)), '', ingest)).status, 503)
  assert.equal((await handle(request('x'.repeat(2 * 1024 * 1024 + 1)), secret, ingest)).status, 413)
  assert.equal((await handle(request('{'), secret, ingest)).status, 400)
  assert.equal((await handle(request(JSON.stringify({ ...begin, action: 'alter' })), secret, ingest)).status, 400)
  const row = {
    kind: 'ledger', name: 'Sales', source_id: 'ledger-guid', category: null, voucher_date: null,
    details: { opening_balance: null, closing_balance: '-123.45' },
  }
  const batch = { action: 'batch', run, payload: { number: 1, rows: [row] } }
  const malformed = { ...batch, payload: { number: 1, rows: [{ ...row, details: { closing_balance: {} } }] } }
  assert.equal((await handle(request(JSON.stringify(malformed)), secret, ingest)).status, 400)
  assert.equal(calls, 0)
  const response = await handle(request(JSON.stringify(begin)), secret, ingest)
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { status: 'running' })
  assert.equal((await handle(request(JSON.stringify(batch)), secret, ingest)).status, 200)
  assert.equal(calls, 2)
})
