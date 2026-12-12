import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

export class Fault extends Error {
  constructor(status, code, message) {
    super(message)
    this.status = status
    this.code = code
  }
}

export const invalid = (message) => new Fault(400, 'invalid_request', message)
export const denied = () => new Fault(403, 'permission_denied', 'This operation is unavailable for this credential.')
export const expired = () => new Fault(401, 'unauthorized', 'Provide a valid bearer token.')
export const missing = () => new Fault(404, 'not_found', 'No matching resource.')
export const overloaded = () => new Fault(429, 'busy', 'Too many requests. Try again later.')
export const isObject = (obj) => !!obj && typeof obj === 'object' && !Array.isArray(obj)
export const identifier = (prefix) => prefix + '_' + randomBytes(18).toString('base64url')
export const digest = (s) => createHash('sha256').update(s).digest('hex')

export function equal(a, b) {
  if (!a || !b || typeof a !== 'string' || typeof b !== 'string') return false
  return timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest())
}

export function only(value, fields) {
  if (!isObject(value) || Object.keys(value).some(k => !fields.includes(k))) {
    throw invalid('Unsupported fields. Accepted fields are ' + fields.join(', ') + '.')
  }
}

export function bearer(req) {
  const match = /^Bearer ([\w.~+/-]+=*)$/i.exec(req.headers.authorization || '')
  return match && match[1].length <= 512 ? match[1] : ''
}

export function json(res, status, value) {
  if (res.destroyed || res.writableEnded) return
  const body = JSON.stringify(value)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) })
  res.end(body)
}

export function apiError(err) {
  const fault = err instanceof Fault ? err : new Fault(500, 'internal_error', 'The request could not be completed.')
  return { status: fault.status, body: { error: { type: fault.code, code: fault.code, message: fault.message } } }
}

export async function readJson(req, limit = 128 * 1024) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) {
    throw new Fault(415, 'content_type', 'Use application/json.')
  }
  const tooLarge = () => new Fault(413, 'body_too_large', 'Request exceeds the byte limit.')
  if (Number(req.headers['content-length']) > limit) throw tooLarge()
  const chunks = []
  let length = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length
    if (length > limit) throw tooLarge()
    chunks.push(chunk)
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
  } catch {
    throw invalid('Malformed JSON.')
  }
}

export function throttle({ max, now = Date.now, windowMs = 60_000, capacity = 2048 }) {
  const callers = new Map()
  return function consume(id) {
    const time = now()
    let row = callers.get(id)
    if (!row || row.until <= time) {
      if (callers.size >= capacity) {
        for (const [k,v] of callers) if (v.until <= time) callers.delete(k)
        if (callers.size >= capacity) throw overloaded()
      }
      row = { n: 0, until: time + windowMs }
      callers.set(id, row)
    }
    if (++row.n > max) throw overloaded()
  }
}
