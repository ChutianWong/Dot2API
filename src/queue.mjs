import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto'
import { Fault, invalid, missing, overloaded, identifier } from './http.mjs'

const live = new Set(['queued', 'claimed'])
const conflict = () => new Fault(409, 'state_conflict', 'This operation conflicts with the current job state.')
const idempotencyConflict = () => new Fault(409, 'idempotency_conflict', 'Use each Idempotency-Key with only one input.')

// Single-owner, single-writer queue. A claim is never silently reassigned:
// after a lost reply we cannot tell whether an external action already ran.
export function createQueue({ db, key, now = Date.now, timeoutMs = 600_000,
  retentionMs = 900_000, capacity = 64, maxRows = 2048 }) {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw Error('A 32-byte queue encryption key is required.')
  const mac = str => createHmac('sha256', key).update(str).digest('hex')
  db.exec(
    "CREATE TABLE IF NOT EXISTS jobs (" +
    "id TEXT NOT NULL UNIQUE, state TEXT NOT NULL, created INTEGER NOT NULL, deadline INTEGER NOT NULL, " +
    "ended INTEGER, payload BLOB, idem TEXT UNIQUE, fingerprint TEXT NOT NULL, claim_hash TEXT, answer_hash TEXT);" +
    "CREATE INDEX IF NOT EXISTS jobs_by_state ON jobs(state,created);" +
    "CREATE INDEX IF NOT EXISTS jobs_by_end ON jobs(ended);"
  )
  const seal = (id, phase, text) => {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    cipher.setAAD(Buffer.from(id + '/' + phase))
    const data = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()])
    return Buffer.concat([iv, cipher.getAuthTag(), data])
  }
  const open = (id, phase, payload) => {
    const decipher = createDecipheriv('aes-256-gcm', key, payload.slice(0, 12))
    decipher.setAAD(Buffer.from(id + '/' + phase))
    decipher.setAuthTag(payload.slice(12, 28))
    return Buffer.concat([decipher.update(payload.slice(28)), decipher.final()]).toString('utf8')
  }
  const expired = db.prepare("UPDATE jobs SET state='expired',ended=?,payload=NULL,claim_hash=NULL WHERE ended IS NULL AND deadline<=?")
  const remove = db.prepare("DELETE FROM jobs WHERE ended IS NOT NULL AND ended<=?")
  const byId = db.prepare("SELECT * FROM jobs WHERE id=?")
  const first = db.prepare("SELECT id,state FROM jobs WHERE ended IS NULL ORDER BY rowid LIMIT 1")
  const outstanding = db.prepare("SELECT count(*) AS total,count(*) FILTER (WHERE ended IS NULL) AS pending FROM jobs")
  const byIdem = db.prepare("SELECT id,fingerprint FROM jobs WHERE idem=?")
  const insert = db.prepare("INSERT INTO jobs(id,state,created,deadline,payload,idem,fingerprint) VALUES(?,'queued',?,?,?,?,?)")
  const take = db.prepare("UPDATE jobs SET state='claimed',claim_hash=?,payload=NULL WHERE id=? AND state='queued'")
  const complete = db.prepare("UPDATE jobs SET state=?,payload=?,ended=?,answer_hash=? WHERE id=? AND state='claimed'")
  const stop = db.prepare("UPDATE jobs SET state='cancelled',payload=NULL,ended=?,claim_hash=NULL WHERE id=? AND ended IS NULL")

  function sweep() {
    const at = now()
    expired.run(at,at)
    remove.run(at-retentionMs)
  }

  function head() {
    sweep()
    const row = first.get()
    return row?.state === 'queued' ? row.id : null
  }

  function recall(prompt, idempotencyKey) {
    sweep()
    const row = byIdem.get(mac('idem/' + idempotencyKey))
    if (!row) return null
    if (row.fingerprint !== mac('request/' + prompt)) throw idempotencyConflict()
    return { id:row.id, reused:true }
  }

  function enqueue(prompt, idempotencyKey) {
    if (typeof prompt !== 'string' || !prompt.trim() || Buffer.byteLength(prompt) > 65_536) {
      throw invalid('Provide 1 to 65536 bytes of prompt text.')
    }
    if (idempotencyKey !== undefined && !/^[a-zA-Z0-9._:-]{1,128}$/.test(idempotencyKey)) {
      throw invalid('Invalid Idempotency-Key.')
    }
    sweep()
    const idem = idempotencyKey ? mac('idem/' + idempotencyKey) : null
    const fingerprint = mac('request/' + prompt)
    if (idem) {
      const row = byIdem.get(idem)
      if (row && row.fingerprint !== fingerprint) throw idempotencyConflict()
      if (row) return { id: row.id, reused: true }
    }
    const {pending,total} = outstanding.get()
    if (pending >= capacity || total >= maxRows) throw overloaded()
    const id = identifier('job')
    const created = now()
    insert.run(id, created, created + timeoutMs, seal(id, 'input', prompt), idem, fingerprint)
    return { id, reused:false }
  }

  function lookup(id) {
    let row = byId.get(id)
    if (row && (row.ended === null ? row.deadline <= now() : row.ended + retentionMs <= now())) {
      sweep()
      row = byId.get(id)
    }
    if (!row) throw missing()
    return row
  }

  function inspect(id) {
    const row = lookup(id)
    const result = { id, status: row.state, created_at: row.created, expires_at: row.deadline }
    if (row.ended != null) result.finished_at = row.ended
    if (row.state === 'completed') result.text = open(id, 'output', row.payload)
    return result
  }

  function cancel(id) {
    const row = lookup(id)
    if (live.has(row.state)) stop.run(now(), id)
    else if (row.state !== 'cancelled') throw conflict()
    return inspect(id)
  }

  function claim(id) {
    const next = head()
    if (!next || (id && id !== next)) return { available: false }
    const row = byId.get(next)
    const prompt = open(next, 'input', row.payload)
    const claimToken = identifier('claim')
    if (!take.run(mac('claim/' + claimToken), next).changes) return {available:false}
    return { available:true, job_id:next, claim_token:claimToken, text:prompt,
      expires_at:new Date(row.deadline).toISOString() }
  }

  function finish(id, token, text, failed = false) {
    if (typeof token !== 'string' || !token || typeof text !== 'string' ||
        (!failed && !text.trim()) || Buffer.byteLength(text) > 65_536) throw invalid('Invalid reply.')
    const row = lookup(id)
    if (row.claim_hash !== mac('claim/' + token)) throw conflict()
    const state = failed ? 'failed' : 'completed'
    const fingerprint = mac(state + '/' + text)
    if (row.state === state && row.answer_hash === fingerprint) return { accepted:true }
    if (row.state !== 'claimed') throw conflict()
    const payload = failed ? null : seal(id, 'output', text)
    if (!complete.run(state, payload, now(), fingerprint, id).changes) throw conflict()
    return { accepted:true }
  }

  function summary() {
    sweep()
    return {pending:outstanding.get().pending,capacity}
  }
  return {enqueue,recall,inspect,claim,finish,cancel,head,summary,sweep}
}
