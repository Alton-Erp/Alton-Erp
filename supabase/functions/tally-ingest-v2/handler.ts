import { readBody } from '../tally-ingest/handler.ts'

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const hex = /^[a-f0-9]{64}$/
const scope = /^(vouchers|masters|stock|report:[a-z_]{1,32}:\d{4}-\d{2}-\d{2}:\d{4}-\d{2}-\d{2})$/
const identifier = /^[0-9]{1,18}$/
type ObjectBody = Record<string, unknown>
type Transfer = (nonce: string, timestamp: number, body: ObjectBody) => Promise<{
  data: unknown
  error: { code: string } | null
}>

const object = (value: unknown): value is ObjectBody => value !== null && typeof value === 'object' && !Array.isArray(value)

async function authorized(token: string, hashes: string) {
  const candidates = hashes.split(',').map((hash) => hash.trim()).filter((hash) => hex.test(hash)).slice(0, 4)
  if (!hex.test(token) || !candidates.length) return false
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)))
  let valid = 0
  for (const hash of candidates) {
    let difference = 0
    for (let i = 0; i < digest.length; i++) difference |= digest[i] ^ parseInt(hash.slice(i * 2, i * 2 + 2), 16)
    valid |= Number(difference === 0)
  }
  return valid === 1
}

function matches(value: unknown, pattern: RegExp) {
  return typeof value === 'string' && pattern.test(value)
}

function bounded(value: unknown, depth = 0): boolean {
  if (depth > 12) return false
  if (typeof value === 'string') return value.length <= 32768 && !value.includes('\0')
  if (Array.isArray(value)) return value.length <= 10000 && value.every((item) => bounded(item, depth + 1))
  if (object(value)) return Object.entries(value).every(([key, item]) =>
    key.length <= 128 && !['__proto__', 'constructor', 'prototype'].includes(key) && bounded(item, depth + 1))
  return value === null || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))
}

function valid(body: ObjectBody) {
  if (!matches(body.scope, scope)) return false
  if (body.action === 'state') return Object.keys(body).length === 2
  if (body.action === 'recovery') return body.scope === 'vouchers' && matches(body.revision, identifier)
    && Object.keys(body).length === 3
  if (body.action === 'audit') return body.scope === 'vouchers' && matches(body.revision, identifier)
    && matches(body.digest, hex) && Object.keys(body).length === 4
  if (!matches(body.transfer, uuid)) return false
  if (body.action === 'commit') return Object.keys(body).length === 3
  if (body.action === 'begin') return Object.keys(body).length === 4 && object(body.manifest)
    && matches(body.manifest.revision, identifier) && matches(body.manifest.mode, /^(incremental|month|reconcile|replace)$/)
    && typeof body.manifest.parts === 'number' && Number.isInteger(body.manifest.parts) && body.manifest.parts >= 0
    && body.manifest.parts <= 2000 && typeof body.manifest.count === 'number' && Number.isInteger(body.manifest.count)
    && body.manifest.count >= 0 && body.manifest.count <= 200000
  if (body.action !== 'part' || !Number.isInteger(body.number) || !Array.isArray(body.rows)
      || body.rows.length < 1 || body.rows.length > 100 || Object.keys(body).length !== 5) return false
  return body.rows.every((row) => object(row) && Object.keys(row).length === 8 && typeof row.source_id === 'string' && row.source_id.length >= 1
    && row.source_id.length <= 200 && typeof row.name === 'string' && row.name.length >= 1 && row.name.length <= 512
    && matches(row.kind, /^[a-z_]{1,32}$/) && object(row.details)
    && (row.category === null || (typeof row.category === 'string' && row.category.length <= 512))
    && (row.record_date === null || matches(row.record_date, /^\d{4}-\d{2}-\d{2}$/))
    && (row.master_id === null || matches(row.master_id, identifier))
    && (row.alter_id === null || matches(row.alter_id, identifier))
    && (row.kind !== 'voucher' || (
      matches(row.source_id, /^[a-z0-9_.:-]{1,128}$/) && row.record_date !== null && row.master_id !== null && row.alter_id !== null
      && [row.details.cancelled, row.details.optional].every((flag) => flag === null || typeof flag === 'boolean')
      && Array.isArray(row.details.ledger_entries) && Array.isArray(row.details.inventory_entries)
      && row.details.ledger_entries.every((entry) => object(entry)
        && (entry.amount === undefined || entry.amount === null || matches(entry.amount, /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/))))))
}

export async function handleV2(request: Request, hashes: string, transfer: Transfer): Promise<Response> {
  const reply = (body: unknown, status: number) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } })
  if (request.method !== 'POST') return reply({ error: 'method' }, 405)
  if (!(await authorized(request.headers.get('x-tally-connector-token') ?? '', hashes))) return reply({ error: 'unauthorized' }, 401)
  const nonce = request.headers.get('x-tally-request-id') ?? ''
  const stamp = request.headers.get('x-tally-timestamp') ?? ''
  const timestamp = Number(stamp)
  if (!uuid.test(nonce) || !/^\d{10}$/.test(stamp) || Math.abs(Date.now() / 1000 - timestamp) > 300) {
    return reply({ error: 'expired_or_invalid_request' }, 400)
  }
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    return reply({ error: 'content_type' }, 415)
  }
  if (Number(request.headers.get('content-length')) > 2 * 1024 * 1024) return reply({ error: 'size' }, 413)
  let body: unknown
  try {
    body = await readBody(request)
  } catch (error) {
    return error instanceof RangeError ? reply({ error: 'size' }, 413) : reply({ error: 'json' }, 400)
  }
  if (!object(body) || !bounded(body) || !valid(body)) return reply({ error: 'payload' }, 400)
  try {
    const { data, error } = await transfer(nonce, timestamp, body)
    if (!error) {
      if (object(data) && data.status === 'rate_limited') return reply(data, 429)
      if (object(data) && data.status === 'invalid_transfer') return reply(data, 400)
      if (object(data) && data.status === 'transfer_conflict') return reply(data, 409)
      return reply(data, 200)
    }
    if (error.code === '42501') return reply({ error: 'source_unavailable' }, 403)
    if (error.code === '55000') return reply({ error: 'transfer_conflict' }, 409)
    if (error.code.startsWith('22') || error.code.startsWith('23')) return reply({ error: 'invalid_transfer' }, 400)
  } catch {
    return reply({ error: 'sync_unavailable' }, 503)
  }
  return reply({ error: 'sync_unavailable' }, 503)
}
