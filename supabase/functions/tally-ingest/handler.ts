const MAX_BODY_BYTES = 2 * 1024 * 1024
const TOKEN_PATTERN = /^[a-f0-9]{64}$/
const RUN_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/
const KINDS = ['ledger', 'voucher', 'stock_item', 'stock_group']
type Action = 'begin' | 'batch' | 'finish' | 'fail'
type ObjectBody = Record<string, unknown>

function object(value: unknown): value is ObjectBody {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function nullableText(value: unknown) {
  return value === null || (typeof value === 'string' && !value.includes('\0'))
}

function entries(value: unknown, fields: string[]) {
  return Array.isArray(value) && value.every((line) =>
    object(line) && Object.entries(line).every(([key, field]) => fields.includes(key) && nullableText(field)))
}

function validDetails(kind: string, details: unknown) {
  if (!object(details)) return false
  if (kind === 'voucher') {
    return nullableText(details.party) && nullableText(details.narration)
      && [details.cancelled, details.optional].every((flag) => flag === null || typeof flag === 'boolean')
      && entries(details.ledger_entries, ['ledger', 'amount', 'deemed_positive'])
      && entries(details.inventory_entries, ['item', 'actual_quantity', 'billed_quantity', 'rate', 'amount', 'movement'])
      && Object.keys(details).length === 6
  }
  if (kind === 'stock_group') return Object.keys(details).length === 0
  return nullableText(details.opening_balance) && nullableText(details.closing_balance)
    && (kind === 'ledger'
      ? Object.keys(details).length === 2
      : nullableText(details.unit) && Object.keys(details).length === 3)
}

function valid(action: Action, payload: ObjectBody) {
  if (action === 'begin') return typeof payload.coverage_end === 'string' && DATE_PATTERN.test(payload.coverage_end)
  if (action === 'fail') return Object.keys(payload).length === 0
  if (action === 'finish') {
    const counts = payload.counts
    return positiveInteger(payload.batches) && object(counts) && KINDS.every((kind) => positiveInteger(counts[kind]))
  }
  return positiveInteger(payload.number) && Array.isArray(payload.rows) && payload.rows.length >= 1
    && payload.rows.length <= 100 && payload.rows.every((row) =>
      object(row) && typeof row.kind === 'string' && KINDS.includes(row.kind)
      && typeof row.source_id === 'string' && row.source_id.length >= 1 && row.source_id.length <= 128
      && typeof row.name === 'string' && row.name.length >= 1 && row.name.length <= 512
      && (row.category === null || (typeof row.category === 'string' && row.category.length <= 512))
      && (row.kind === 'voucher'
        ? typeof row.voucher_date === 'string' && DATE_PATTERN.test(row.voucher_date)
        : row.voucher_date === null)
      && validDetails(row.kind, row.details))
}

async function sameToken(supplied: string, expected: string) {
  const encoder = new TextEncoder()
  const [left, right] = await Promise.all([supplied, expected].map(async (value) =>
    new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)))))
  let difference = 0
  for (let i = 0; i < left.length; i++) difference |= left[i] ^ right[i]
  return difference === 0
}

export async function readBody(request: Request): Promise<unknown> {
  const reader = request.body?.getReader()
  if (!reader) throw new SyntaxError('Missing body')
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_BODY_BYTES) {
        await reader.cancel()
        throw new RangeError('Body too large')
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
}

type Ingest = (action: Action, run: string, payload: ObjectBody) => Promise<{ data: unknown; error: { code: string } | null }>

export async function handle(request: Request, secret: string, ingest: Ingest): Promise<Response> {
  const reply = (payload: unknown, status: number) =>
    Response.json(payload, { status, headers: { 'Cache-Control': 'no-store' } })
  if (request.method !== 'POST') return reply({ error: 'method' }, 405)
  if (!TOKEN_PATTERN.test(secret)) return reply({ error: 'unavailable' }, 503)
  const token = request.headers.get('x-tally-connector-token') ?? ''
  if (!TOKEN_PATTERN.test(token) || !(await sameToken(token, secret))) return reply({ error: 'unauthorized' }, 401)
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    return reply({ error: 'content_type' }, 415)
  }
  if (Number(request.headers.get('content-length')) > MAX_BODY_BYTES) return reply({ error: 'size' }, 413)

  let body: unknown
  try {
    body = await readBody(request)
  } catch (error) {
    return error instanceof RangeError ? reply({ error: 'size' }, 413) : reply({ error: 'json' }, 400)
  }
  if (!object(body) || typeof body.run !== 'string' || !RUN_PATTERN.test(body.run) || !object(body.payload)) {
    return reply({ error: 'envelope' }, 400)
  }
  const { action, run, payload } = body
  if ((action !== 'begin' && action !== 'batch' && action !== 'finish' && action !== 'fail') || !valid(action, payload)) {
    return reply({ error: 'payload' }, 400)
  }
  try {
    const { data, error } = await ingest(action, run, payload)
    if (!error) return reply(data, 200)
    if (error.code === '55000') return reply({ error: 'run_conflict' }, 409)
    if (error.code === '42501') return reply({ error: 'source_unavailable' }, 403)
    if (error.code.startsWith('22') || error.code.startsWith('23')) return reply({ error: 'invalid_transfer' }, 400)
  } catch {
    return reply({ error: 'sync_unavailable' }, 503)
  }
  return reply({ error: 'sync_unavailable' }, 503)
}
