import { createHash, randomBytes } from 'node:crypto'
import { digest, equal, Fault, isObject, json, readJson, throttle } from './http.mjs'

const SCOPE = 'mcp:dot'
const MINUTE = 60_000
const DAY = 1440 * MINUTE
const MAX_BODY = 16 * 1024
const COOKIE = '__Host-dot-consent'
const CSP = "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action "
const random = () => randomBytes(32).toString('base64url')
const opaque = value => typeof value === 'string' && /^[\w-]{43}$/.test(value)
const escapeHtml = s => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

function fail(code = 'invalid_request', status = 400) {
  throw new Fault(status, code, code)
}

function httpsUrl(value) {
  if (typeof value !== 'string' || value.length > 2048 || !/^https:\/\/[!-~]+$/.test(value) ||
      /[\\#*]/.test(value) || !URL.canParse(value)) throw new TypeError('Expected an HTTPS URL')
  const u = new URL(value)
  if (u.username || u.password || !u.hostname.split('.').every(s => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(s)) ||
      /(^|\.)localhost$|^127\.|^0\.0\.0\.0$/.test(u.hostname) ||
      (value !== u.href && value !== u.origin)) throw new TypeError('Expected a canonical public HTTPS URL')
  return u
}

function uniqueList(value, valid) {
  return Array.isArray(value) && value.length > 0 && value.length <= 16 &&
    Array.from(value).every(valid) && new Set(value).size === value.length
}

function parameters(text) {
  const fields = Object.create(null)
  for (const [k, v] of new URLSearchParams(text)) {
    if (k in fields || k.includes('\uFFFD') || v.includes('\uFFFD')) fail()
    fields[k] = v
  }
  return fields
}

async function readBody(req, registration) {
  if (req.headers['content-encoding']) fail('invalid_request', 415)
  if (Number(req.headers['content-length']) > MAX_BODY) fail('invalid_request', 413)
  const timer = setTimeout(() => req.destroy(), 15_000).unref()
  try {
    if (registration) return await readJson(req, MAX_BODY)
    if (!/^application\/x-www-form-urlencoded(?:\s*;|$)/i.test(req.headers['content-type'] || '')) {
      fail('invalid_request', 415)
    }
    const chunks = []
    let length = 0
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      length += chunk.length
      if (length > MAX_BODY) fail('invalid_request', 413)
      chunks.push(chunk)
    }
    return parameters(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
  } catch (error) {
    if (error instanceof Fault) throw error
    fail()
  } finally {
    clearTimeout(timer)
  }
}

function consentPage(resource, grant, nonce) {
  return [
    '<!doctype html><html lang="en"><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<title>Authorize Dot2API</title><main><h1>Connect to Dot2API?</h1>',
    '<p>Only approve a connection you just started in ChatGPT.</p>',
    '<p>This lets the client subscribe to job events, claim queued requests, read their contents,',
    'and submit or decline results. Scope <code>mcp:dot</code>.</p>',
    '<p>Server <code>' + escapeHtml(resource) + '</code><br>',
    'Callback <code>' + escapeHtml(grant.redirect_uri) + '</code></p>',
    '<p>Use the local pairing code from your Dot2API server. Never enter an OpenAI password,',
    'verification code, API key, or session token.</p>',
    '<form method="post" action="/oauth/authorize" autocomplete="off">',
    '<input type="hidden" name="nonce" value="' + nonce + '">',
    '<label>Dot2API pairing code <input type="password" name="pairing_code"',
    'required maxlength="256" autocomplete="off"></label>',
    '<button name="decision" value="allow">Allow access</button>',
    '<button name="decision" value="deny" formnovalidate>Deny</button>',
    '</form></main></html>'
  ].join('\n')
}

// One owner and one issuer per database. Never infer the public origin from request headers.
export function createOAuth({ db, publicUrl, pairingSecret, now = Date.now, redirectUris }) {
  const issuer = httpsUrl(publicUrl).origin
  if (publicUrl !== issuer && publicUrl !== issuer + '/') throw new TypeError('publicUrl must be an origin')
  if (typeof pairingSecret !== 'string' || !/^[!-~]{32,256}$/.test(pairingSecret)) {
    throw new TypeError('Use a random local pairing code of 32-256 printable ASCII characters without spaces')
  }
  if (!uniqueList(redirectUris, value => {
    const url = httpsUrl(value)
    return !['code', 'state', 'iss', 'error'].some(key => url.searchParams.has(key))
  })) throw new TypeError('Supply 1-16 distinct HTTPS redirect URIs without OAuth response parameters')
  const allowed = new Set(redirectUris)
  const resource = issuer + '/mcp'
  const metadataPath = '/.well-known/oauth-protected-resource'
  const challenge = 'Bearer resource_metadata="' + issuer + metadataPath + '/mcp", scope="' + SCOPE + '"'
  const protectedResource = {
    resource, authorization_servers: [issuer], scopes_supported: [SCOPE], bearer_methods_supported: ['header']
  }
  const server = {
    issuer, authorization_response_iss_parameter_supported: true,
    authorization_endpoint: issuer + '/oauth/authorize', registration_endpoint: issuer + '/oauth/register',
    token_endpoint: issuer + '/oauth/token', revocation_endpoint: issuer + '/oauth/revoke',
    token_endpoint_auth_methods_supported: ['none'], revocation_endpoint_auth_methods_supported: ['none'],
    response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'],
    scopes_supported: [SCOPE], code_challenge_methods_supported: ['S256']
  }

  if (!db.prepare('PRAGMA foreign_keys').get().foreign_keys) {
    throw new Error('OAuth requires SQLite foreign key enforcement for replay-history cleanup')
  }
  // Each grant progresses from a pending form to a code to one rotating token pair.
  db.exec(`
    CREATE TABLE IF NOT EXISTS dot_oauth_clients (
      id TEXT PRIMARY KEY, redirects TEXT NOT NULL, refresh INTEGER NOT NULL,
      registered INTEGER NOT NULL, last_used INTEGER
    );
    CREATE TABLE IF NOT EXISTS dot_oauth_grants (
      id INTEGER PRIMARY KEY AUTOINCREMENT, client_id TEXT NOT NULL REFERENCES dot_oauth_clients(id),
      resource TEXT NOT NULL, scope TEXT NOT NULL, redirect_uri TEXT NOT NULL, challenge TEXT NOT NULL,
      pending_hash TEXT UNIQUE, state TEXT, code_hash TEXT UNIQUE,
      access_hash TEXT UNIQUE, refresh_hash TEXT UNIQUE, issued INTEGER, access_until INTEGER,
      rotations INTEGER NOT NULL DEFAULT 0, expires INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS dot_oauth_spent (
      hash TEXT PRIMARY KEY, grant_id INTEGER NOT NULL REFERENCES dot_oauth_grants(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS dot_oauth_spent_grant ON dot_oauth_spent(grant_id)
  `)

  // Commit before sending any credentials. A replay must commit the revocation even on invalid_grant.
  function write(operation) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const time = now()
      db.prepare('DELETE FROM dot_oauth_grants WHERE expires <= ?').run(time)
      const result = operation(time)
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  function register(body, time) {
    if (!isObject(body) || !uniqueList(body.redirect_uris, uri => allowed.has(uri))) fail('invalid_redirect_uri')
    const grants = body.grant_types === undefined ? server.grant_types_supported : body.grant_types
    if (!uniqueList(grants, g => server.grant_types_supported.includes(g)) || !grants.includes('authorization_code') ||
        (body.response_types !== undefined && !uniqueList(body.response_types, r => r === 'code')) ||
        (body.scope !== undefined && body.scope !== SCOPE) ||
        (body.token_endpoint_auth_method !== undefined && body.token_endpoint_auth_method !== 'none')) {
      fail('invalid_client_metadata')
    }
    db.prepare(`DELETE FROM dot_oauth_clients WHERE COALESCE(last_used, registered) < ?
      AND id NOT IN (SELECT client_id FROM dot_oauth_grants)`).run(time - 90 * DAY)
    if (db.prepare('SELECT count(*) AS n FROM dot_oauth_clients').get().n >= 512) {
      const removed = db.prepare(`DELETE FROM dot_oauth_clients WHERE id = (SELECT id FROM dot_oauth_clients
        WHERE last_used IS NULL AND id NOT IN (SELECT client_id FROM dot_oauth_grants) ORDER BY registered LIMIT 1)`).run()
      if (!removed.changes) fail('temporarily_unavailable', 429)
    }
    const clientId = random()
    db.prepare('INSERT INTO dot_oauth_clients(id, redirects, refresh, registered) VALUES(?,?,?,?)')
      .run(clientId, JSON.stringify(body.redirect_uris), Number(grants.includes('refresh_token')), time)
    return {
      client_id: clientId, client_id_issued_at: Math.floor(time / 1000), redirect_uris: body.redirect_uris,
      token_endpoint_auth_method: 'none', grant_types: grants, response_types: ['code'], scope: SCOPE
    }
  }

  function redirect(grant, fields) {
    const params = new URLSearchParams({ ...fields, iss: issuer })
    if (grant.state != null) params.set('state', grant.state)
    return grant.redirect_uri + (grant.redirect_uri.includes('?') ? '&' : '?') + params
  }

  function begin(p, time) {
    const client = db.prepare('SELECT redirects FROM dot_oauth_clients WHERE id=?').get(p.client_id || '')
    if (!client || !allowed.has(p.redirect_uri) || !JSON.parse(client.redirects).includes(p.redirect_uri)) fail()
    if (p.state !== undefined && !/^[\x20-\x7e]{1,2048}$/.test(p.state)) fail()
    if (p.response_type !== 'code') return { location: redirect(p, { error: 'unsupported_response_type' }) }
    if (p.resource !== resource) return { location: redirect(p, { error: 'invalid_target' }) }
    if (p.scope !== undefined && p.scope !== SCOPE) return { location: redirect(p, { error: 'invalid_scope' }) }
    if (p.code_challenge_method !== 'S256' || !opaque(p.code_challenge) ||
        (p.response_mode !== undefined && p.response_mode !== 'query')) {
      return { location: redirect(p, { error: 'invalid_request' }) }
    }
    if (db.prepare('SELECT count(*) AS n FROM dot_oauth_grants WHERE pending_hash IS NOT NULL').get().n >= 256) {
      fail('temporarily_unavailable', 429)
    }
    const cookie = random()
    const nonce = random()
    db.prepare(`INSERT INTO dot_oauth_grants(client_id,resource,scope,redirect_uri,challenge,pending_hash,state,expires)
      VALUES(?,?,?,?,?,?,?,?)`).run(p.client_id, resource, SCOPE, p.redirect_uri, p.code_challenge,
      digest(cookie + nonce), p.state ?? null, time + 5 * MINUTE)
    return { cookie, nonce }
  }

  function consent(req, p, time) {
    const origin = req.headers.origin
    if ((origin && origin !== 'null' && origin !== issuer) ||
        (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin')) fail('access_denied', 403)
    const cookie = req.headers.cookie?.split(/;\s*/).find(k => k.startsWith(COOKIE + '='))?.slice(COOKIE.length + 1)
    if (!opaque(cookie) || !opaque(p.nonce) || !['allow', 'deny'].includes(p.decision)) fail()
    const grant = db.prepare('SELECT * FROM dot_oauth_grants WHERE pending_hash=? AND resource=?')
      .get(digest(cookie + p.nonce), resource)
    if (!grant || !allowed.has(grant.redirect_uri)) fail()
    if (p.decision === 'deny' || !equal(pairingSecret, p.pairing_code)) {
      db.prepare('DELETE FROM dot_oauth_grants WHERE id=?').run(grant.id)
      return redirect(grant, { error: 'access_denied' })
    }
    if (db.prepare('SELECT count(*) AS n FROM dot_oauth_grants WHERE code_hash IS NOT NULL').get().n >= 64) {
      fail('temporarily_unavailable', 429)
    }
    const code = random()
    db.prepare('UPDATE dot_oauth_grants SET pending_hash=NULL, state=NULL, code_hash=?, expires=? WHERE id=?')
      .run(digest(code), time + MINUTE, grant.id)
    return redirect(grant, { code })
  }

  function token(p, time) {
    if (!server.grant_types_supported.includes(p.grant_type)) fail('unsupported_grant_type')
    if (p.resource !== resource) fail('invalid_target')
    if (p.scope !== undefined && p.scope !== SCOPE) fail('invalid_scope')
    const client = db.prepare('SELECT * FROM dot_oauth_clients WHERE id=?').get(p.client_id || '')
    if (!client) fail('invalid_client')
    const refresh = p.grant_type === 'refresh_token'
    const presented = refresh ? p.refresh_token : p.code
    if (!opaque(presented)) fail('invalid_grant')
    const hash = digest(presented)
    const grant = refresh
      ? db.prepare(`SELECT * FROM dot_oauth_grants WHERE refresh_hash=?
          OR id=(SELECT grant_id FROM dot_oauth_spent WHERE hash=?)`).get(hash, hash)
      : db.prepare('SELECT * FROM dot_oauth_grants WHERE code_hash=?').get(hash)
    if (!grant || grant.client_id !== client.id || grant.scope !== SCOPE ||
        grant.resource !== resource || !allowed.has(grant.redirect_uri)) fail('invalid_grant')
    // OAuth 2.1 omits redirect_uri at exchange. Check older clients' values exactly when supplied.
    if (p.redirect_uri !== undefined && p.redirect_uri !== grant.redirect_uri) fail('invalid_grant')
    if (!refresh && (!/^[\w.~-]{43,128}$/.test(p.code_verifier || '') ||
        !equal(createHash('sha256').update(p.code_verifier).digest('base64url'), grant.challenge))) fail('invalid_grant')
    if ((refresh ? hash !== grant.refresh_hash : grant.issued != null) || grant.rotations >= 4096) {
      db.prepare('DELETE FROM dot_oauth_grants WHERE id=?').run(grant.id)
      return null
    }
    if (refresh) db.prepare('INSERT INTO dot_oauth_spent(hash, grant_id) VALUES(?,?)').run(hash, grant.id)
    const expires = refresh ? grant.expires : time + (client.refresh ? 30 * DAY : 15 * MINUTE)
    const seconds = Math.min(900, Math.floor((expires - time) / 1000))
    if (seconds < 1) fail('invalid_grant')
    const access = random()
    const next = client.refresh ? random() : undefined
    db.prepare(`UPDATE dot_oauth_grants SET access_hash=?, refresh_hash=?, issued=?, access_until=?,
      expires=?, rotations=rotations+? WHERE id=?`).run(digest(access), next ? digest(next) : null,
      time, time + seconds * 1000, expires, Number(refresh), grant.id)
    db.prepare('UPDATE dot_oauth_clients SET last_used=? WHERE id=?').run(time, client.id)
    return { token_type: 'Bearer', access_token: access, expires_in: seconds, refresh_token: next, scope: SCOPE }
  }

  function revoke(p) {
    if (!p.token || !p.client_id) fail()
    const hash = digest(p.token)
    db.prepare('DELETE FROM dot_oauth_grants WHERE client_id=? AND resource=? AND (access_hash=? OR refresh_hash=?)')
      .run(p.client_id, resource, hash, hash)
  }

  const lookup = db.prepare(`SELECT id,redirect_uri FROM dot_oauth_grants WHERE access_hash=? AND resource=?
    AND scope=? AND issued<=? AND access_until>? AND expires>?`)
  const getGrant = db.prepare(`SELECT redirect_uri FROM dot_oauth_grants WHERE id=? AND resource=?
    AND scope=? AND issued<=? AND expires>?`)
  function principal(value) {
    if (!opaque(value)) return null
    const time = now()
    const grant = lookup.get(digest(value), resource, SCOPE, time, time, time)
    return grant && allowed.has(grant.redirect_uri) ? 'oauth:' + grant.id : null
  }
  function isAuthorized(value) { return principal(value) !== null }
  // An access-token refresh retains the grant. Revocation or absolute grant
  // expiry also invalidates its webhook subscriptions, including after restart.
  function activePrincipal(subject) {
    if (!/^oauth:[1-9]\d*$/.test(subject)) return false
    const time = now()
    const grant = getGrant.get(Number(subject.slice(6)), resource, SCOPE, time, time)
    return !!grant && allowed.has(grant.redirect_uri)
  }

  function revokeAll() {
    write(() => db.exec('DELETE FROM dot_oauth_grants'))
  }

  const limit = max => throttle({ max, now })
  const metadata = limit(120)
  const routes = new Map([
    [metadataPath, { GET: metadata }], [metadataPath + '/mcp', { GET: metadata }],
    ['/.well-known/oauth-authorization-server', { GET: metadata }],
    ['/oauth/authorize', { GET: limit(30), POST: limit(12) }],
    ['/oauth/register', { POST: limit(12) }], ['/oauth/token', { POST: limit(60) }],
    ['/oauth/revoke', { POST: limit(60) }]
  ])
  const total = limit(360)
  async function handle(req, res) {
    const path = req.url.split('?', 1)[0]
    const route = routes.get(path)
    if (!route) return false
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Pragma', 'no-cache')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('X-Frame-Options', 'DENY')
    res.setHeader('Content-Security-Policy', CSP + "'none'")
    try {
      total('all')
      if (!Object.hasOwn(route, req.method)) {
        res.setHeader('Allow', Object.keys(route).join(', '))
        fail('invalid_request', 405)
      }
      route[req.method]('global')
      if (req.url.length > 8192) fail('invalid_request', 414)
      if (req.method === 'GET') {
        if (req.headers['transfer-encoding'] || Number(req.headers['content-length']) > 0) fail()
        if (path === '/oauth/authorize') {
          const p = parameters(req.url.slice(path.length + 1))
          const form = write(time => begin(p, time))
          if (form.location) {
            res.writeHead(302, { Location: form.location }).end()
          } else {
            res.writeHead(200, {
              'Content-Type': 'text/html; charset=utf-8',
              'Content-Security-Policy': CSP + "'self' " + new URL(p.redirect_uri).origin,
              'Set-Cookie': COOKIE + '=' + form.cookie + '; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=300'
            }).end(consentPage(resource, p, form.nonce))
          }
        } else json(res, 200, path === '/.well-known/oauth-authorization-server' ? server : protectedResource)
      } else {
        if (req.url !== path) fail()
        const p = await readBody(req, path === '/oauth/register')
        if (path === '/oauth/register') {
          json(res, 201, write(time => register(p, time)))
        } else if (path === '/oauth/authorize') {
          const location = write(time => consent(req, p, time))
          // A 303 converts the POST to a GET so the pairing code stays on this server.
          res.writeHead(303, { Location: location }).end()
        } else {
          if (req.headers.authorization || 'client_secret' in p || 'client_assertion' in p) fail('invalid_client')
          if (path === '/oauth/token') {
            const result = write(time => token(p, time))
            if (!result) fail('invalid_grant')
            json(res, 200, result)
          } else {
            write(() => revoke(p))
            res.writeHead(200).end()
          }
        }
      }
    } catch (error) {
      if (!res.headersSent && !res.destroyed) {
        if (!req.complete) res.setHeader('Connection', 'close')
        const status = error instanceof Fault ? error.status : 500
        if (status === 429) res.setHeader('Retry-After', '60')
        json(res, status, { error: status === 429 ? 'temporarily_unavailable' :
          status === 500 ? 'server_error' : status === 415 || status === 413 ? 'invalid_request' : error.code })
      }
    }
    return true
  }
  return { handle, isAuthorized, principal, activePrincipal, challenge, revokeAll }
}
