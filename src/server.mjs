import http from 'node:http'
import { EventEmitter, once } from 'node:events'
import { createQueue } from './queue.mjs'
import { createMcp } from './mcp.mjs'
import { createEvents } from './events.mjs'
import { createOAuth } from './oauth.mjs'
import { principals } from './state.mjs'
import { parseInput, startStream, streamError, deliver } from './formats.mjs'
import { Fault, apiError, bearer, denied, digest, equal, expired, json, missing, overloaded, readJson, throttle } from './http.mjs'

const noWorker = () => new Fault(503,'dot_offline','Connect an authorized Dot before submitting a request.')
const isFinished = status => !['claimed','queued'].includes(status)
const allowedOrigins = new Set(['https://chatgpt.com'])

export function createGateway({
  db, keys, textBackend = null, publicUrl, redirectUris = [], callbackHosts = [],
  manual = false, now = Date.now, timeoutMs = 600_000, retentionMs = 900_000,
  capacity = 64, rate = 60, transport,
}) {
  const identities = principals(db,keys)
  const queue = createQueue({db,key:Buffer.from(keys.encryption,'base64url'),now,timeoutMs,retentionMs,capacity})
  const oauth = publicUrl ? createOAuth({db,publicUrl,redirectUris,pairingSecret:keys.pair,now}) : null
  let pendingHost
  const workerId = 'manual:' + digest(keys.mcp)
  const isActive = id => id===workerId || !!oauth?.activePrincipal(id)
  const events = createEvents({db,callbackHosts,now,transport,isActive,
    onBlockedHost:host=>{pendingHost=host}})
  const subscribed = db.prepare('SELECT DISTINCT owner FROM ev_subscriptions')
  const purge = db.prepare('DELETE FROM ev_subscriptions WHERE owner=?')
  function subscribers() {
    return subscribed.all().map(row=>row.owner).filter(id=>{
      if (isActive(id)) return events.activeCount(id)>0
      purge.run(id)
      return false
    })
  }
  const count = () => subscribers().reduce((n,id)=>n+events.activeCount(id),0)
  const allowed = new Set(allowedOrigins)
  if (publicUrl) allowed.add(new URL(publicUrl).origin)
  const signals = new EventEmitter()
  signals.setMaxListeners(0)
  const traffic = throttle({max:rate,now})
  const reads = throttle({max:Math.max(rate*10,240),now})
  const connections = new Set()
  let stopped = false
  let lastHead = null
  let waiting = 0

  function wake() {
    if (stopped) return
    const id = queue.head()
    if (id && id !== lastHead && count() > 0) {
      for (const subscriber of subscribers()) events.publish(subscriber,id)
      lastHead = id
    }
    if (!id) lastHead = null
    // Notify waiters only after SQLite has committed the new state.
    signals.emit('change')
  }
  const mcp = createMcp({queue,events,changed(refresh=false) {
    if (refresh) lastHead=null
    wake()
  }})

  function tick() {
    if (stopped) return
    try {
      wake()
      events.flush().catch(()=>process.stderr.write('Webhook delivery deferred.\n'))
    } catch { process.stderr.write('Queue maintenance deferred.\n') }
  }

  function waitForJob(id,signal) {
    return new Promise((resolve,reject) => {
      function done(value,err) {
        signals.off('change',check)
        signal.removeEventListener('abort',cancel)
        if (err) reject(err)
        else resolve(value)
      }
      const cancel = () => done(null,new Fault(499,'disconnected','Client disconnected.'))
      function check() {
        try {
          if (stopped || signal.aborted) return cancel()
          const value=queue.inspect(id)
          if (isFinished(value.status)) done(value)
        } catch (e) { done(null,e) }
      }
      signals.on('change',check)
      signal.addEventListener('abort',cancel,{once:true})
      check()
    })
  }

  function submit(text,idem) {
    if (!manual && !count()) {
      // A caller may still retrieve a completed idempotent result when
      // the connector goes offline. Never enqueue new work in this state.
      if (idem) {
        const previous=queue.recall(text,idem)
        if (previous) return previous
      }
      throw noWorker()
    }
    const job=queue.enqueue(text,idem)
    wake()
    return job
  }

  async function handle(req,res) {
    const signal = new AbortController()
    connections.add(signal)
    res.once('close',()=>{
      connections.delete(signal)
      if (!res.writableFinished) signal.abort()
    })
    res.setHeader('Cache-Control','no-store')
    res.setHeader('X-Content-Type-Options','nosniff')
    res.setHeader('Referrer-Policy','no-referrer')
    const path = req.url.split('?',1)[0]
    // The consent form sends no referrer and may carry an opaque Origin.
    // Its own handler checks the form cookie, nonce, issuer and fetch site.
    if (oauth && path === '/oauth/authorize' && await oauth.handle(req,res)) return
    // Untrusted websites must not drive a local API through the browser.
    if (req.headers.origin && !allowed.has(req.headers.origin)) throw denied()
    if (path === '/healthz' && req.method === 'GET') return json(res,200,{ok:true})
    if (oauth && await oauth.handle(req,res)) return
    if (req.url !== path) throw missing()
    const token = bearer(req)
    if (path === '/mcp') {
      const authorize = () => {
        const principal = equal(token,keys.mcp) ? workerId : oauth?.principal(token)
        if (principal) return principal
        res.setHeader('WWW-Authenticate',oauth?.challenge || 'Bearer realm="dot2api"')
        throw expired()
      }
      authorize()
      reads('mcp')
      return mcp(req,res,authorize)
    }
    if (!path.startsWith('/v1/')) throw missing()
    const who = identities.resolve(token)
    const personal = who.role === 'owner'
    const ready = personal ? !!(manual || count()) : !!textBackend
    if (req.method === 'GET' && path === '/v1/models') {
      reads(who.id)
      return json(res,200,{object:'list',data:[{id:who.model,object:'model',created:0,owned_by:'dot2api'}]})
    }
    if (req.method === 'GET' && path === '/v1/status') {
      reads(who.id)
      const details = personal ? {...queue.summary(),subscriptions:count(),manual,
        oauth:!!oauth,unverified_callback_host:pendingHost} : {}
      return json(res,200,{model:who.model,ready,...details})
    }
    if (path === '/v1/jobs' || path.startsWith('/v1/jobs/')) {
      if (!personal) throw denied()
      if (path === '/v1/jobs' && req.method === 'POST') {
        traffic(who.id)
        const {text}=parseInput('job',await readJson(req),'dot')
        if (signal.signal.aborted) return
        const job=submit(text,req.headers['idempotency-key'])
        res.setHeader('Location','/v1/jobs/'+job.id)
        return json(res,job.reused ? 200 : 202,{...queue.inspect(job.id),reused:job.reused})
      }
      const match = /^\/v1\/jobs\/(job_[\w-]{24})$/.exec(path)
      if (!match) throw missing()
      reads(who.id)
      if (req.method === 'GET') return json(res,200,queue.inspect(match[1]))
      if (req.method === 'DELETE') {
        const cancelled=queue.cancel(match[1])
        wake()
        return json(res,200,cancelled)
      }
      throw missing()
    }
    const kind = path === '/v1/chat/completions' ? 'chat' : path === '/v1/responses' ? 'responses' : null
    if (req.method !== 'POST' || !kind) throw missing()
    traffic(who.id)
    const {text,stream} = parseInput(kind,await readJson(req),who.model)
    if (signal.signal.aborted) return
    identities.resolve(token)
    const idem = req.headers['idempotency-key']
    let job
    if (personal) {
      if (waiting >= capacity*2) throw overloaded()
      job=submit(text,idem)
      waiting++
      res.setHeader('X-Dot2API-Job',job.id)
    } else if (!textBackend) {
      throw new Fault(503,'text_offline','No local text service is configured.')
    }
    let cleanup
    try {
      if (stream) cleanup=startStream(res)
      let answer
      if (personal) {
        const reply=await waitForJob(job.id,signal.signal)
        if (reply.status === 'expired') throw new Fault(504,'job_expired','The request expired without a confirmed answer.')
        if (reply.status === 'cancelled') throw new Fault(409,'job_cancelled','The request was cancelled.')
        if (reply.status !== 'completed') throw new Fault(502,'job_failed','The Dot could not complete this request.')
        answer=reply.text
      } else {
        answer=await textBackend(text,signal.signal)
        identities.resolve(token)
      }
      if (!signal.signal.aborted) deliver(res,kind,who.model,answer,stream,json)
    } catch (err) {
      if (res.headersSent && !res.destroyed) streamError(res,kind,apiError(err).body)
      else throw err
    } finally {
      if (personal) {
        waiting--
        // With an idempotency key the job remains retrievable on reconnect.
        if (signal.signal.aborted && !stopped && idem===undefined) {
          try {queue.cancel(job.id);wake()} catch { /* already terminal */ }
        }
      }
      cleanup?.()
    }
  }

  const server = http.createServer({maxHeaderSize:16_384,requestTimeout:20_000,headersTimeout:12_000},(req,res)=>{
    handle(req,res).catch(error=>{
      if (res.destroyed || res.writableEnded) return
      if (res.headersSent) { res.destroy(); return }
      const {status,body}=apiError(error)
      if (status===429) res.setHeader('Retry-After','60')
      if (status===401 && !res.hasHeader('WWW-Authenticate')) res.setHeader('WWW-Authenticate','Bearer')
      if (!req.complete) res.setHeader('Connection','close')
      json(res,status,body)
    }).finally(()=>{if (!req.readableEnded) req.resume()})
  })
  server.maxConnections=1024
  let ticker
  async function listen(port=0) {
    server.listen(port,'127.0.0.1')
    await once(server,'listening')
    tick()
    ticker=setInterval(tick,500)
    ticker.unref()
    return 'http://127.0.0.1:'+server.address().port
  }
  async function close() {
    if (stopped) return
    stopped=true
    clearInterval(ticker)
    for (const controller of connections) controller.abort()
    signals.emit('change')
    const closed=new Promise(resolve=>server.close(resolve))
    server.closeAllConnections()
    await closed
    await events.flush().catch(()=>{})
  }
  return {listen,close,identities}
}
