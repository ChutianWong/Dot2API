import test from 'node:test'
import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {once} from 'node:events'
import http from 'node:http'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {initialize,readKeys,openState} from '../src/state.mjs'
import {createGateway} from '../src/server.mjs'
import {loopbackRequest} from '../src/loopback.mjs'

const run=promisify(execFile)
const cwd=fileURLToPath(new URL('../',import.meta.url))
async function serve(t,handler) {
  const server=http.createServer(handler)
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>new Promise(resolve=>server.close(resolve)))
  return {server,url:'http://127.0.0.1:'+server.address().port}
}

test('loopback transport rejects external targets and never follows a redirect',async t=>{
  let hits=0
  const redirect=await serve(t,(req,res)=>{
    hits++
    res.writeHead(307,{location:'/other'}).end()
  })
  assert.throws(()=>loopbackRequest('https://example.test/'))
  assert.throws(()=>loopbackRequest('http://localhost:9000/'))
  await assert.rejects(loopbackRequest(redirect.url),/redirect refused/)
  assert.equal(hits,1)
})

test('CLI, demo and member text ignore inherited HTTP proxies even on proxy-aware Node',async t=>{
  let proxyConnections=0,localCalls=0
  const proxy=await serve(t,(_req,res)=>{res.writeHead(502).end()})
  proxy.server.on('connection',()=>proxyConnections++)
  proxy.server.on('connect',(_req,socket)=>socket.destroy())
  const backend=await serve(t,(req,res)=>{
    localCalls++
    req.resume()
    res.end(JSON.stringify({done:true,response:'local'}))
  })
  const dir=mkdtempSync(join(tmpdir(),'dot2api-local-'))
  initialize(dir)
  const db=openState()
  const app=createGateway({db,keys:readKeys(dir)})
  const base=await app.listen()
  t.after(async()=>{await app.close();db.close();rmSync(dir,{recursive:true,force:true})})
  const env={...process.env,NODE_USE_ENV_PROXY:'1',DOT2API_HOME:dir,DOT2API_PORT:new URL(base).port,
    HTTP_PROXY:proxy.url,HTTPS_PROXY:proxy.url,http_proxy:proxy.url,https_proxy:proxy.url,
    NO_PROXY:'',no_proxy:'',FAKE_TEXT:backend.url+'/api/generate'}
  const opts={env,cwd,timeout:15_000,windowsHide:true}
  const doctor=await run(process.execPath,['bin/dot2api.mjs','doctor'],opts)
  assert.match(doctor.stdout,/Gateway reachable/)
  const demo=await run(process.execPath,['bin/dot2api.mjs','demo'],opts)
  assert.match(demo.stdout,/4\/4/)
  const check="import {createTextBackend} from './src/text.mjs';const call=createTextBackend({model:'fixture',endpoint:process.env.FAKE_TEXT});console.log(await call('test'))"
  const member=await run(process.execPath,['--input-type=module','-e',check],opts)
  assert.equal(member.stdout.trim(),'local')
  assert.equal(localCalls,1)
  assert.equal(proxyConnections,0)
})
