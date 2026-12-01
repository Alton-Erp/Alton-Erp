import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { handleV2 } from '../../supabase/functions/tally-ingest-v2/handler.ts'

const current = 'a'.repeat(64)
const rotating = 'b'.repeat(64)
const digest = (value: string) => createHash('sha256').update(value).digest('hex')
const hashes = [current, rotating].map(digest).join(',')

const request = (body: unknown, token = current, timestamp = Math.floor(Date.now() / 1000)) => new Request('https://example.test', {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-tally-connector-token': token,
    'x-tally-request-id': randomUUID(), 'x-tally-timestamp': String(timestamp) },
  body: typeof body === 'string' ? body : JSON.stringify(body),
})

test('Phase 2 authentication supports overlapping hashes and revoke without invoking privileged work', async () => {
  let calls = 0
  const execute = async () => {
    calls++
    return { data: { status: 'ready' }, error: null }
  }
  const state = { action: 'state', scope: 'vouchers' }
  assert.equal((await handleV2(request(state, 'c'.repeat(64)), hashes, execute)).status, 401)
  assert.equal((await handleV2(request(state, rotating), digest(current), execute)).status, 401)
  assert.equal((await handleV2(request(state, current), '', execute)).status, 401)
  assert.equal(calls, 0)
  assert.equal((await handleV2(request(state, rotating), hashes, execute)).status, 200)
  assert.equal(calls, 1)
})

test('Phase 2 rejects expired or malformed payloads and returns the server rate limit', async () => {
  let called = false
  const execute = async () => {
    called = true
    return { data: { status: 'rate_limited' }, error: null }
  }
  const state = { action: 'state', scope: 'vouchers' }
  assert.equal((await handleV2(request(state, current, Math.floor(Date.now() / 1000) - 301), hashes, execute)).status, 400)
  assert.equal((await handleV2(request('x'.repeat(2 * 1024 * 1024 + 1)), hashes, execute)).status, 413)
  assert.equal((await handleV2(request({ action: 'state', scope: 'unsupported' }), hashes, execute)).status, 400)
  assert.equal((await handleV2(request({ action: 'part', scope: 'vouchers', number: 1, transfer: randomUUID(), rows: [{}] }), hashes, execute)).status, 400)
  assert.equal(called, false)
  assert.equal((await handleV2(request(state), hashes, execute)).status, 429)
})
