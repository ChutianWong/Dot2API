import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createOAuth } from '../src/oauth.mjs'

// Only the ephemeral loopback server receives requests. Callback URLs are inspected as strings.
const publicUrl = 'https://dot.example'
const resource = publicUrl + '/mcp'
const callback = 'https://client.example/oauth/return'
const alternate = 'https://client.example/oauth/other'
const pairingSecret = randomBytes(32).toString('base64url')
const config = { publicUrl, pairingSecret, redirectUris: [callback, alternate] }
const verifier = randomBytes(48).toString('base64url')
const codeChallenge = createHash('sha256').update(verifier).digest('base64url')
const state = 'opaque+/=&#?'
const scope = 'mcp:dot'
const minute = 60_000

async function fixture(t) {
  const db = new DatabaseSync(':memory:')
  let time = Date.UTC(2026, 0, 1)
  const now = () => time
  const oauth = createOAuth({ ...config, db, now })
  const server = createServer(async (req, res) => {
    if (await oauth.handle(req, res)) return
    let text = ''
    for await (const chunk of req) text += chunk
    res.writeHead(404).end(text)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    db.close()
  })
  const base = 'http://127.0.0.1:' + server.address().port
  async function send(path, options = {}) {
    assert.ok(path.startsWith('/'))
    const r = await fetch(base + path, { ...options, redirect: 'manual' })
    const text = await r.text()
    return {
      status: r.status, headers: r.headers, text,
      body: r.headers.get('content-type')?.startsWith('application/json') ? JSON.parse(text) : null,
      redirect: r.headers.has('location') ? new URL(r.headers.get('location')) : null
    }
  }
  const post = (path, fields, headers) => send(path, { method: 'POST', body: new URLSearchParams(fields), headers })
  const register = (values = {}) => send('/oauth/register', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ redirect_uris: [callback], token_endpoint_auth_method: 'none', ...values })
  })
  async function client(values) {
    const result = await register(values)
    assert.equal(result.status, 201)
    return result.body.client_id
  }
  function authorize(id, values = {}) {
    const q = new URLSearchParams({
      response_type: 'code', client_id: id, redirect_uri: callback, scope, state, resource,
      code_challenge_method: 'S256', code_challenge: codeChallenge, ...values
    })
    return send('/oauth/authorize?' + q)
  }
  async function open(id, values) {
    const page = await authorize(id, values)
    assert.equal(page.status, 200)
    const nonce = page.text.match(/name="nonce" value="([\w-]+)"/)?.[1]
    assert.ok(nonce)
    return { page, nonce, cookie: page.headers.get('set-cookie').split(';')[0] }
  }
  const decide = ({ nonce, cookie }, fields = {}, headers = {}) => post('/oauth/authorize',
    { nonce, decision: 'allow', pairing_code: pairingSecret, ...fields }, { cookie, origin: publicUrl, ...headers })
  async function approve(id) {
    const response = await decide(await open(id))
    assert.equal(response.status, 303)
    assert.equal(response.redirect.origin + response.redirect.pathname, callback)
    assert.equal(response.redirect.searchParams.get('iss'), publicUrl)
    assert.equal(response.redirect.searchParams.get('state'), state)
    const code = response.redirect.searchParams.get('code')
    assert.ok(code)
    return code
  }
  const exchange = (id, code, values = {}) => post('/oauth/token', {
    grant_type: 'authorization_code', client_id: id, code, redirect_uri: callback,
    code_verifier: verifier, resource, ...values
  })
  const refresh = (id, token, values = {}) => post('/oauth/token', {
    grant_type: 'refresh_token', client_id: id, refresh_token: token, resource, ...values
  })
  async function issue(id) {
    const response = await exchange(id, await approve(id))
    assert.equal(response.status, 200)
    return response.body
  }
  return { db, now, advance: ms => { time += ms }, oauth, send, post, register, client,
    authorize, open, decide, approve, exchange, refresh, issue }
}

test('configuration fails closed on unsafe origins, callbacks and short pairing codes', t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  for (const value of ['http://dot.example', 'https://name:pass@dot.example', 'https://dot.example/path',
    'https://dot.example?a', 'https://dot.example#', 'https://localhost', 'https://127.0.0.1', undefined]) {
    assert.throws(() => createOAuth({ ...config, db, publicUrl: value }), TypeError)
  }
  for (const redirectUris of [[], Array(1), undefined, [callback, callback], ['http://localhost/cb'], ['https://[::1]/cb'],
    ['https://*.example/cb'], [callback + '#'], [callback + '?code=preseeded'], ['https://x@y.example/cb']]) {
    assert.throws(() => createOAuth({ ...config, db, redirectUris }), TypeError)
  }
  assert.throws(() => createOAuth({ ...config, db, pairingSecret: 'short' }), TypeError)
  db.exec('PRAGMA foreign_keys=OFF')
  assert.throws(() => createOAuth({ ...config, db }), /foreign key/)
})

test('discovery and challenge pin issuer and MCP audience, other routes keep their bodies', async t => {
  const f = await fixture(t)
  const path = '/.well-known/oauth-protected-resource'
  assert.equal(f.oauth.challenge, 'Bearer resource_metadata="' + publicUrl + path + '/mcp", scope="mcp:dot"')
  for (const route of [path, path + '/mcp']) {
    const result = await f.send(route, { headers: { 'x-forwarded-host': 'untrusted.example' } })
    assert.equal(result.status, 200)
    assert.equal(result.body.resource, resource)
    assert.deepEqual(result.body.authorization_servers, [publicUrl])
    assert.deepEqual(result.body.scopes_supported, [scope])
    assert.equal(result.headers.get('cache-control'), 'no-store')
  }
  const { body } = await f.send('/.well-known/oauth-authorization-server')
  assert.equal(body.issuer, publicUrl)
  assert.equal(body.authorization_response_iss_parameter_supported, true)
  assert.deepEqual(body.code_challenge_methods_supported, ['S256'])
  assert.deepEqual(body.token_endpoint_auth_methods_supported, ['none'])
  for (const [field, path] of Object.entries({ registration: 'register', authorization: 'authorize',
    token: 'token', revocation: 'revoke' })) assert.equal(body[field + '_endpoint'], publicUrl + '/oauth/' + path)
  for (const route of ['/mcp', '/v1/responses', '/oauth/tokenize']) {
    const other = await f.send(route, { method: 'POST', body: 'untouched' })
    assert.equal(other.status, 404)
    assert.equal(other.text, 'untouched')
    assert.equal(other.headers.get('cache-control'), null)
  }
})

test('DCR restricts every redirect and client capability, ignores untrusted display metadata', async t => {
  const f = await fixture(t)
  for (const redirect_uris of [[], [callback, callback + '/'], [callback + '?next=elsewhere'], ['http://localhost/cb']]) {
    assert.equal((await f.register({ redirect_uris })).body.error, 'invalid_redirect_uri')
  }
  for (const change of [{ scope: 'mcp:dot admin' }, { response_types: ['token'] },
    { grant_types: ['client_credentials'] }, { token_endpoint_auth_method: 'client_secret_basic' }]) {
    assert.equal((await f.register(change)).body.error, 'invalid_client_metadata')
  }
  const result = await f.register({ client_name: '<script>bad</script>', logo_uri: 'https://invalid.example/' })
  assert.equal(result.status, 201)
  assert.equal(result.body.token_endpoint_auth_method, 'none')
  assert.equal(result.body.client_secret, undefined)
  const id = result.body.client_id
  for (const redirect_uri of [alternate, callback + '/', 'https://other.example/cb']) {
    const r = await f.authorize(id, { redirect_uri })
    assert.equal(r.status, 400)
    assert.equal(r.redirect, null)
  }
  assert.equal((await f.authorize('unregistered')).redirect, null)
  assert.doesNotMatch((await f.open(id)).page.text, /script>|invalid\.example/)
})

test('authorization rejects invalid requests without offering consent or losing issuer and state', async t => {
  const f = await fixture(t)
  const id = await f.client()
  for (const [fields, error] of [
    [{ scope: 'mcp:dot write' }, 'invalid_scope'], [{ resource: publicUrl }, 'invalid_target'],
    [{ resource: '' }, 'invalid_target'], [{ response_type: 'token' }, 'unsupported_response_type'],
    [{ code_challenge_method: 'plain' }, 'invalid_request'], [{ code_challenge: 'short' }, 'invalid_request']
  ]) {
    const r = await f.authorize(id, fields)
    assert.equal(r.status, 302)
    assert.equal(r.redirect.searchParams.get('error'), error)
    assert.equal(r.redirect.searchParams.get('iss'), publicUrl)
    assert.equal(r.redirect.searchParams.get('state'), state)
    assert.equal(r.redirect.searchParams.has('code'), false)
  }
  const duplicate = await f.send('/oauth/authorize?client_id=' + id + '&client_id=other')
  assert.equal(duplicate.status, 400)
  assert.equal(duplicate.redirect, null)
})

test('explicit one-time consent binds the browser and never echoes the pairing secret', async t => {
  const f = await fixture(t)
  const id = await f.client()
  const form = await f.open(id)
  const { headers, text } = form.page
  assert.equal(headers.get('referrer-policy'), 'no-referrer')
  assert.equal(headers.get('cache-control'), 'no-store')
  assert.match(headers.get('content-security-policy'), /default-src 'none'.*frame-ancestors 'none'.*form-action 'self'/)
  assert.match(headers.get('set-cookie'), /^__Host-.*; Secure; HttpOnly; SameSite=Strict; Path=\/; Max-Age=300$/)
  assert.ok(text.includes('mcp:dot') && text.includes(callback) && text.includes('Deny'))
  assert.ok(!text.includes(pairingSecret) && !text.includes(state))
  assert.equal((await f.decide(form, {}, { cookie: '' })).status, 400)
  assert.equal((await f.decide(form, {}, { origin: 'https://unrelated.example' })).status, 403)
  assert.equal((await f.decide(form, { decision: '' })).status, 400)
  const second = await f.open(id)
  assert.equal((await f.decide({ ...form, cookie: second.cookie })).status, 400)
  const wrong = await f.decide(form, { pairing_code: 'wrong' })
  assert.equal(wrong.redirect.searchParams.get('error'), 'access_denied')
  assert.equal((await f.decide(form)).status, 400)
  const denied = await f.decide(second, { decision: 'deny', pairing_code: '' })
  assert.equal(denied.redirect.searchParams.get('error'), 'access_denied')
  assert.equal(denied.redirect.searchParams.get('iss'), publicUrl)
  assert.equal(denied.redirect.searchParams.has('code'), false)
  const third = await f.open(id)
  const result = await f.decide(third, { redirect_uri: alternate, state: 'changed' }, { origin: 'null' })
  assert.equal(result.status, 303)
  assert.ok(result.redirect.href.startsWith(callback + '?'))
  assert.ok(!result.redirect.href.includes(pairingSecret))
  assert.equal(result.redirect.searchParams.get('state'), state)
  assert.equal((await f.decide(third)).status, 400)
})

test('PKCE and grant binding, opaque storage, restart and code replay', async t => {
  const f = await fixture(t)
  const id = await f.client()
  const other = await f.client()
  const code = await f.approve(id)
  for (const change of [{ client_id: other }, { redirect_uri: alternate }, { code_verifier: verifier + 'A' },
    { code_verifier: '' }, { resource: resource + '/' }, { scope: 'admin' }, { client_secret: 'unused' }]) {
    assert.equal((await f.exchange(id, code, change)).status, 400)
  }
  const response = await f.exchange(id, code)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  const { access_token: access, refresh_token: refresh, ...fields } = response.body
  assert.deepEqual(fields, { token_type: 'Bearer', scope, expires_in: 900 })
  assert.ok(access && refresh && access !== refresh)
  for (const invalid of [pairingSecret, id, code, refresh, 'Bearer ' + access, '', undefined, null, 2]) {
    assert.equal(f.oauth.isAuthorized(invalid), false)
  }
  assert.equal(f.oauth.isAuthorized(access), true)
  const restarted = overrides => createOAuth({ db: f.db, now: f.now, ...config, ...overrides })
  assert.equal(restarted({}).isAuthorized(access), true)
  assert.equal(restarted({ publicUrl: 'https://other.example' }).isAuthorized(access), false)
  assert.equal(restarted({ redirectUris: [alternate] }).isAuthorized(access), false)
  const stored = JSON.stringify(f.db.prepare('SELECT * FROM dot_oauth_grants').all())
  for (const secret of [pairingSecret, code, access, refresh, verifier]) assert.ok(!stored.includes(secret))
  assert.equal((await f.exchange(id, code)).body.error, 'invalid_grant')
  assert.equal(f.oauth.isAuthorized(access), false)
  assert.equal((await f.refresh(id, refresh)).body.error, 'invalid_grant')
})

test('OAuth 2.1 exchange may omit redirect_uri, but resource and S256 proof remain required', async t => {
  const f = await fixture(t)
  const client_id = await f.client()
  const code = await f.approve(client_id)
  const fields = { grant_type: 'authorization_code', client_id, code, code_verifier: verifier }
  assert.equal((await f.post('/oauth/token', fields)).body.error, 'invalid_target')
  assert.equal((await f.post('/oauth/token', { ...fields, resource, code_verifier: '' })).body.error, 'invalid_grant')
  const { body } = await f.post('/oauth/token', { ...fields, resource })
  assert.equal(f.oauth.isAuthorized(body.access_token), true)
})

test('competing code redemptions cannot mint two token pairs', async t => {
  const f = await fixture(t)
  const id = await f.client()
  const code = await f.approve(id)
  const replies = await Promise.all([f.exchange(id, code), f.exchange(id, code)])
  assert.deepEqual(replies.map(r => r.status).sort(), [200, 400])
  const first = replies.find(r => r.status === 200).body
  assert.equal(f.oauth.isAuthorized(first.access_token), false)
  assert.equal((await f.refresh(id, first.refresh_token)).body.error, 'invalid_grant')
})

test('refresh rotates both tokens, detects older replay and revokes only that grant', async t => {
  const f = await fixture(t)
  const id = await f.client()
  const other = await f.client()
  const separate = await f.issue(other)
  const first = await f.issue(id)
  for (const fields of [{ client_id: other }, { scope: 'admin' }, { resource: publicUrl }]) {
    assert.equal((await f.refresh(id, first.refresh_token, fields)).status, 400)
  }
  const next = (await f.refresh(id, first.refresh_token)).body
  assert.notEqual(next.access_token, first.access_token)
  assert.notEqual(next.refresh_token, first.refresh_token)
  assert.equal(f.oauth.isAuthorized(first.access_token), false)
  assert.equal(f.oauth.isAuthorized(next.access_token), true)
  const latest = (await f.refresh(id, next.refresh_token)).body
  assert.equal(f.oauth.isAuthorized(latest.access_token), true)
  assert.equal((await f.refresh(id, first.refresh_token)).body.error, 'invalid_grant')
  assert.equal(f.oauth.isAuthorized(latest.access_token), false)
  assert.equal((await f.refresh(id, latest.refresh_token)).body.error, 'invalid_grant')
  assert.equal(f.oauth.isAuthorized(separate.access_token), true)
  assert.equal(f.db.prepare('SELECT count(*) n FROM dot_oauth_spent').get().n, 0)
})

test('consent, code, access and absolute refresh deadlines cannot slide', async t => {
  const f = await fixture(t)
  const id = await f.client()
  const form = await f.open(id)
  f.advance(5 * minute)
  assert.equal((await f.decide(form)).status, 400)
  const code = await f.approve(id)
  f.advance(minute)
  assert.equal((await f.exchange(id, code)).body.error, 'invalid_grant')
  const first = await f.issue(id)
  f.advance(15 * minute)
  assert.equal(f.oauth.isAuthorized(first.access_token), false)
  const second = (await f.refresh(id, first.refresh_token)).body
  assert.equal(f.oauth.isAuthorized(second.access_token), true)
  f.advance((30 * 1440 - 15) * minute - 5000)
  const final = (await f.refresh(id, second.refresh_token)).body
  assert.equal(final.expires_in, 5)
  f.advance(5000)
  assert.equal(f.oauth.isAuthorized(final.access_token), false)
  assert.equal((await f.refresh(id, final.refresh_token)).body.error, 'invalid_grant')
})

test('client revocation and operator reset invalidate the intended credentials and preserve DCR', async t => {
  const f = await fixture(t)
  const id = await f.client()
  const other = await f.client({ grant_types: ['authorization_code'] })
  const second = await f.issue(other)
  assert.equal(second.refresh_token, undefined)
  const revoke = (client_id, token) => f.post('/oauth/revoke', { client_id, token })
  assert.equal((await revoke(id, second.access_token)).status, 200)
  assert.equal(f.oauth.isAuthorized(second.access_token), true)
  for (const field of ['access_token', 'refresh_token']) {
    const first = await f.issue(id)
    assert.equal((await revoke(id, first[field])).status, 200)
    assert.equal((await revoke(id, first[field])).status, 200)
    assert.equal(f.oauth.isAuthorized(first.access_token), false)
    assert.equal((await f.refresh(id, first.refresh_token)).body.error, 'invalid_grant')
  }
  const current = await f.issue(id)
  const code = await f.approve(id)
  const form = await f.open(id)
  f.oauth.revokeAll()
  assert.equal(f.oauth.isAuthorized(current.access_token), false)
  assert.equal(f.oauth.isAuthorized(second.access_token), false)
  assert.equal((await f.refresh(id, current.refresh_token)).body.error, 'invalid_grant')
  assert.equal((await f.exchange(id, code)).body.error, 'invalid_grant')
  assert.equal((await f.decide(form)).status, 400)
  assert.equal(f.oauth.isAuthorized((await f.issue(id)).access_token), true)
})

test('malformed, oversized and excessive public requests are bounded and fail closed', async t => {
  const f = await fixture(t)
  assert.equal((await f.send('/oauth/token')).status, 405)
  assert.equal((await f.send('/oauth/token', { method: 'POST', body: 'x' })).status, 415)
  assert.equal((await f.post('/oauth/token', { token: 'x'.repeat(17000) })).status, 413)
  assert.equal((await f.post('/oauth/token?code=leak', {})).status, 400)
  const malformed = await f.send('/oauth/register', {
    method: 'POST', body: '{', headers: { 'content-type': 'application/json' }
  })
  assert.equal(malformed.status, 400)
  for (let n = 0; n < 11; n++) await f.client()
  const limited = await f.register()
  assert.equal(limited.status, 429)
  assert.ok(limited.headers.has('retry-after'))
  assert.equal(limited.headers.get('cache-control'), 'no-store')
  f.advance(minute)
  assert.equal((await f.register()).status, 201)
})
