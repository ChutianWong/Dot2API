import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import dns from 'node:dns/promises';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';

const EVENT = 'job.ready';
const DAY = 86_400_000;
const VERIFY_MS = 5 * 60_000;
const ROTATE_MS = 5 * 60_000;
const TIMEOUT_MS = 10_000;
const MAX_REPLY = 8192;
const MAX_ATTEMPTS = 5;
const MAX_OWNER = 16;
const MAX_TOTAL = 1024;
const nonce = () => randomBytes(24).toString('base64url');
const digest = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('base64url');

class EventError extends Error {}

function rpc(code, message, reason) {
  const error = Object.assign(new EventError(message), { code });
  if (reason) error.data = { reason };
  return error;
}
const invalid = () => rpc(-32602, 'Invalid event parameters');
const unavailable = () => rpc(-32000, 'Event subscription limit reached');
const failed = reason => rpc(-32015, 'Callback verification failed', reason);

function sanitize(error) {
  if (error instanceof EventError) throw error;
  throw rpc(-32603, 'Event operation failed');
}

function guarded(fn) {
  return (...args) => {
    try { return fn(...args); } catch (error) { sanitize(error); }
  };
}

function list() {
  return { events: [{
    name: EVENT,
    description: 'A job for the connected account is ready to retrieve.',
    delivery: ['webhook'],
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    payloadSchema: {
      type: 'object', properties: { job_id: { type: 'string' } },
      required: ['job_id'], additionalProperties: false,
    },
  }] };
}

function identifier(value) {
  if (typeof value !== 'string' || value.length > 1024 || !value.trim() ||
      !value.isWellFormed() || value.includes('\0')) throw invalid();
  return value;
}

function hostname(value) {
  if (typeof value !== 'string' || value.length > 253 || isIP(value) ||
      !/\.[a-z][a-z0-9-]*$/i.test(value) || /\.(?:localhost|local|internal)$/i.test(value) ||
      !value.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) {
    throw invalid();
  }
  return value.toLowerCase();
}

function callback(value, hosts) {
  // Reject ambiguous authorities before URL can normalize userinfo, escapes or slashes.
  if (typeof value !== 'string' || value.length > 4096 || /[\s\\#\x00-\x1f\x7f]/.test(value) ||
      !/^https:\/\/[a-z0-9.-]+(?::443)?(?:[/?]|$)/i.test(value)) throw invalid();
  const url = URL.parse(value);
  if (!url || url.href.length > 4096 || url.port || !hosts.has(url.hostname)) throw invalid();
  return url;
}

function identity(owner, params, hosts) {
  const args = params?.arguments === undefined ? {} : params.arguments;
  if (params?.name !== EVENT || params.delivery?.mode !== 'webhook' ||
      !args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length) throw invalid();
  const url = callback(params.delivery.url, hosts);
  return { id: 'sub_' + digest(owner, url.href, EVENT, {}), url };
}

function signingKey(secret) {
  if (typeof secret !== 'string' || secret.length > 94 || !secret.startsWith('whsec_')) throw invalid();
  const encoded = secret.slice(6);
  const key = Buffer.from(encoded, 'base64');
  if (key.length < 24 || key.length > 64 || key.toString('base64') !== encoded) throw invalid();
  return key;
}

// Conservative subset of globally routable space. Reject mixed DNS answers too.
const reserved = new BlockList();
for (const [ip, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3],
]) reserved.addSubnet(ip, bits);
const unicast = new BlockList();
unicast.addSubnet('2000::', 3, 'ipv6');
for (const [ip, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) {
  reserved.addSubnet(ip, bits, 'ipv6');
}

function publicAddress({ address, family }) {
  if (isIP(address) !== family || address.includes('%')) return false;
  if (family === 4) return !reserved.check(address);
  return family === 6 && unicast.check(address, 'ipv6') && !reserved.check(address, 'ipv6');
}

async function post(target, { headers, body, signal }) {
  const url = new URL(target);
  const records = await dns.lookup(url.hostname, { all: true, order: 'ipv4first' });
  signal.throwIfAborted();
  if (!records.length || !records.every(publicAddress)) throw failed('address_rejected');
  const { address, family } = records[0];
  return new Promise((resolve, reject) => {
    // Keep the original URL for Host, SNI and certificate checks. Supply exactly
    // one vetted address to a fresh socket, with no second lookup or redirect.
    const request = https.request(url, {
      method: 'POST', headers, signal, agent: false, rejectUnauthorized: true,
      servername: url.hostname, family, autoSelectFamily: false,
      lookup: (_host, _options, done) => done(null, address, family),
    }, response => {
      if (response.statusCode < 200 || response.statusCode >= 300) {
        resolve({ status: response.statusCode, body: '' });
        response.destroy();
        return;
      }
      const chunks = [];
      let size = 0;
      response.on('error', reject);
      response.on('data', chunk => {
        size += chunk.length;
        if (size > MAX_REPLY) response.destroy(failed('response_too_large'));
        else chunks.push(chunk);
      });
      response.on('end', () => resolve({
        status: response.statusCode, body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    request.on('error', reject);
    request.end(body);
  });
}

async function send(transport, sub, messageId, body, time) {
  const timestamp = String(Math.floor(time / 1000));
  const keys = [sub.secret];
  if (sub.previous && sub.rotate_until > time) keys.push(sub.previous);
  const signatures = keys.map(secret => 'v1,' + createHmac('sha256', signingKey(secret))
    .update(messageId + '.' + timestamp + '.').update(body).digest('base64'));
  const headers = {
    'Content-Type': 'application/json',
    'webhook-id': messageId,
    'webhook-timestamp': timestamp,
    'webhook-signature': signatures.join(' '),
    'X-MCP-Subscription-Id': sub.id,
  };
  const controller = new AbortController();
  const { signal } = controller;
  let timer;
  try {
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(failed('timeout'));
      }, TIMEOUT_MS);
    });
    const reply = await Promise.race([transport(sub.url, { headers, body, signal }), deadline]);
    if (!Number.isInteger(reply.status) || reply.status < 100 || reply.status > 599) throw failed('invalid_response');
    if (reply.status < 200 || reply.status >= 300) return { status: reply.status, body: '' };
    if (typeof reply.body !== 'string' ||
        Buffer.byteLength(reply.body) > MAX_REPLY) throw failed('invalid_response');
    return reply;
  } catch (error) {
    if (signal.aborted || ['AbortError', 'TimeoutError'].includes(error?.name) ||
        error?.code === 'ETIMEDOUT') throw failed('timeout');
    throw failed('request_failed');
  } finally {
    clearTimeout(timer);
  }
}

async function verify(transport, sub, now) {
  const challenge = nonce();
  const start = now();
  const body = JSON.stringify({ type: 'verification', challenge });
  const reply = await send(transport, sub, 'msg_' + nonce(), body, start);
  if (now() - start >= TIMEOUT_MS) throw failed('timeout');
  let echo;
  try { echo = JSON.parse(reply.body)?.challenge; } catch { /* Invalid challenge. */ }
  if (reply.status < 200 || reply.status >= 300 || typeof echo !== 'string' ||
      !timingSafeEqual(Buffer.from(digest(challenge)), Buffer.from(digest(echo)))) {
    throw failed('challenge_failed');
  }
}

const schema = `
  CREATE TABLE IF NOT EXISTS ev_subscriptions (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, url TEXT NOT NULL, host TEXT NOT NULL,
    secret TEXT NOT NULL, previous TEXT, rotate_until INTEGER,
    verified INTEGER NOT NULL, expires INTEGER NOT NULL, revision TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS ev_owner ON ev_subscriptions(owner, expires);
  CREATE TABLE IF NOT EXISTS ev_outbox (
    sub TEXT NOT NULL, event TEXT NOT NULL, body TEXT, due INTEGER, retain_until INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0, lease TEXT, PRIMARY KEY(sub, event)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS ev_due ON ev_outbox(due);
  CREATE INDEX IF NOT EXISTS ev_retention ON ev_outbox(retain_until) WHERE due IS NULL;
  CREATE TRIGGER IF NOT EXISTS ev_cancel AFTER DELETE ON ev_subscriptions
    BEGIN DELETE FROM ev_outbox WHERE sub = OLD.id; END;
`;

/** Use an authenticated, stable account identifier for owner. The caller owns db. */
export function createEvents({ db, callbackHosts = [], now = Date.now, transport = post, isActive = () => true, onBlockedHost }) {
  if (!Array.isArray(callbackHosts) || typeof now !== 'function' || typeof transport !== 'function') throw invalid();
  const hosts = new Set(callbackHosts.map(hostname));
  const allowed = JSON.stringify([...hosts]);
  const pending = new Map();
  db.exec(schema);
  const sql = source => db.prepare(source);
  const current = sql('SELECT * FROM ev_subscriptions WHERE id = ? AND expires > ?');
  const expire = sql('DELETE FROM ev_subscriptions WHERE expires <= ?');
  const active = 'owner = ? AND expires > ? AND host IN (SELECT value FROM json_each(?))';
  const count = sql('SELECT count(*) AS n FROM ev_subscriptions WHERE ' + active);
  const capacity = sql(`SELECT count(*) AS total, count(*) FILTER (WHERE owner = ?) AS own
    FROM ev_subscriptions WHERE expires > ?`);
  const save = sql(`INSERT INTO ev_subscriptions
    (id, owner, url, host, secret, previous, rotate_until, verified, expires, revision)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET secret = excluded.secret, previous = excluded.previous,
      rotate_until = excluded.rotate_until, verified = excluded.verified,
      expires = excluded.expires, revision = excluded.revision`);
  const remove = sql('DELETE FROM ev_subscriptions WHERE id = ? AND owner = ?');
  const enqueue = sql('INSERT OR IGNORE INTO ev_outbox(sub, event, body, due, retain_until) ' +
    'SELECT id, ?, ?, ?, ? FROM ev_subscriptions WHERE ' + active);
  const claim = sql(`UPDATE ev_outbox SET lease = ?, due = ?, attempts = attempts + 1
    WHERE rowid = (SELECT rowid FROM ev_outbox WHERE due <= ? AND attempts < ?
      ORDER BY due, rowid LIMIT 1) RETURNING *`);
  // Keep a compact per-subscription receipt. A newly connected listener can
  // still be notified when the host re-publishes the current queue head.
  const complete = 'UPDATE ev_outbox SET body = NULL, due = NULL, lease = NULL WHERE ';
  const finish = sql(complete + 'sub = ? AND event = ? AND lease = ?');
  const retry = sql('UPDATE ev_outbox SET due = ?, lease = NULL WHERE sub = ? AND event = ? AND lease = ?');
  const gone = sql(`DELETE FROM ev_subscriptions WHERE id = ? AND revision = ?
    AND EXISTS (SELECT 1 FROM ev_outbox WHERE sub = ? AND event = ? AND lease = ?)`);
  const forget = sql('DELETE FROM ev_outbox WHERE due IS NULL AND retain_until <= ?');
  const retire = sql('UPDATE ev_subscriptions SET previous = NULL, rotate_until = NULL WHERE rotate_until <= ?');
  const exhausted = sql(complete + 'due <= ? AND attempts >= ?');

  // Nest safely inside an application transaction. Never hold a lock over I/O.
  function atomic(fn) {
    db.exec('SAVEPOINT ev_write');
    try {
      const result = fn();
      db.exec('RELEASE ev_write');
      return result;
    } catch (error) {
      db.exec('ROLLBACK TO ev_write; RELEASE ev_write');
      throw error;
    }
  }

  function checkCapacity(owner, time) {
    const { total, own } = capacity.get(owner, time);
    if (total >= MAX_TOTAL || own >= MAX_OWNER) throw unavailable();
  }

  async function subscribe(owner, params) {
    if (!isActive(owner)) throw invalid();
    // Surface only the hostname locally so the owner can verify a first
    // callback. Never authorize a host merely because the client proposed it.
    const raw = params?.delivery?.url;
    if (onBlockedHost && typeof raw === 'string' && raw.length <= 4096) {
      const requested = URL.parse(raw);
      if (requested?.protocol === 'https:' && !hosts.has(requested.hostname)) {
        onBlockedHost(hostname(requested.hostname));
      }
    }
    const { id, url } = identity(identifier(owner), params, hosts);
    const { secret } = params.delivery;
    signingKey(secret);
    const ttl = params.ttlMs ?? DAY;
    if (params.cursor != null || !Number.isSafeInteger(ttl) || ttl < 1) throw invalid();
    const start = now();
    const row = current.get(id, start);
    if (!row) checkCapacity(owner, start);
    let verified = row?.verified;
    if (!row || verified + VERIFY_MS <= start) {
      let flight = pending.get(id);
      if (!flight) {
        if (pending.size >= 64 || [...pending.values()].filter(p => p.owner === owner).length >= MAX_OWNER) {
          throw unavailable();
        }
        flight = { owner, secret, waiters: 0, task: verify(transport, { id, url: url.href, secret }, now) };
        pending.set(id, flight);
      }
      if (flight.secret !== secret) throw failed('verification_pending');
      flight.waiters++;
      try {
        await flight.task;
        if (pending.get(id) !== flight) throw failed('cancelled');
        verified = now();
      } finally {
        if (!--flight.waiters && pending.get(id) === flight) pending.delete(id);
      }
    }
    return atomic(() => {
      if (!isActive(owner)) throw invalid();
      const time = now();
      expire.run(time);
      const old = current.get(id, time);
      if (!old) checkCapacity(owner, time);
      const rotate = old && old.secret !== secret;
      const expires = time + Math.min(ttl, DAY);
      save.run(id, owner, url.href, url.hostname, secret,
        rotate ? old.secret : old?.previous ?? null,
        rotate ? time + ROTATE_MS : old?.rotate_until ?? null, verified, expires, nonce());
      return { id, refreshBefore: new Date(expires).toISOString(), cursor: null, truncated: false };
    });
  }

  function unsubscribe(owner, params) {
    identifier(owner);
    let id;
    if (params?.id !== undefined || params?.subscriptionId !== undefined) {
      id = identifier(params.id ?? params.subscriptionId);
      if (params.id !== undefined && params.subscriptionId !== undefined && params.id !== params.subscriptionId) {
        throw invalid();
      }
    } else {
      id = identity(owner, params, hosts).id;
    }
    if (pending.get(id)?.owner === owner) pending.delete(id);
    remove.run(id, owner);
    return {};
  }

  function activeCount(owner) {
    return count.get(identifier(owner), now(), allowed).n;
  }

  function publish(owner, jobId) {
    identifier(owner);
    identifier(jobId);
    const time = now();
    const eventId = 'evt_' + digest(owner, EVENT, jobId);
    const body = JSON.stringify({
      eventId, name: EVENT, timestamp: new Date(time).toISOString(), data: { job_id: jobId }, cursor: null,
    });
    if (Buffer.byteLength(body) > 256 * 1024) throw invalid();
    return enqueue.run(eventId, body, time, time + DAY, owner, time, allowed).changes;
  }

  async function deliver(item) {
    const key = [item.sub, item.event, item.lease];
    const time = now();
    const sub = current.get(item.sub, time);
    if (!sub || !hosts.has(sub.host)) return finish.run(...key);
    if (!isActive(sub.owner)) return remove.run(sub.id, sub.owner);
    let status;
    try {
      callback(sub.url, hosts);
      ({ status } = await send(transport, sub, item.event, item.body, time));
    } catch {
      status = 0;
    }
    const transient = !status || status === 408 || status === 429 || status >= 500;
    if (status === 410) gone.run(sub.id, sub.revision, ...key);
    if (transient && item.attempts < MAX_ATTEMPTS) {
      retry.run(now() + 5000 * 2 ** (item.attempts - 1), ...key);
    } else {
      finish.run(...key);
    }
  }

  async function drain() {
    const time = now();
    expire.run(time);
    retire.run(time);
    forget.run(time);
    exhausted.run(time, MAX_ATTEMPTS);
    let remaining = 32;
    async function worker() {
      while (remaining-- > 0) {
        const start = now();
        const item = claim.get(nonce(), start + 30_000, start, MAX_ATTEMPTS);
        if (!item) break;
        await deliver(item);
      }
    }
    const results = await Promise.allSettled(Array.from({ length: 4 }, worker));
    const error = results.find(result => result.status === 'rejected');
    if (error) throw error.reason;
  }

  let running;
  function flush() {
    running ??= drain().catch(sanitize).finally(() => { running = undefined; });
    return running;
  }

  return {
    list, flush,
    subscribe: (owner, params) => subscribe(owner, params).catch(sanitize),
    unsubscribe: guarded(unsubscribe),
    publish: guarded(publish),
    activeCount: guarded(activeCount),
  };
}
