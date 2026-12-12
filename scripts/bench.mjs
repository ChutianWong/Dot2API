// Load only the in-process loopback fixture. There is intentionally no host
// parameter. Results describe gateway overhead, never model speed or billing.
import {performance} from 'node:perf_hooks'
import assert from 'node:assert/strict'
import {createGateway} from '../src/server.mjs'
import {openState,freshKeys} from '../src/state.mjs'
import {loopbackRequest} from '../src/loopback.mjs'
import {setTimeout as delay} from 'node:timers/promises'

const n = Number(process.argv[2] ?? 1000)
const concurrency = Number(process.argv[3] ?? 32)
if(!Number.isInteger(n) || n<1 || n>2000 || !Number.isInteger(concurrency) || concurrency<1 || concurrency>96)
  throw Error('Use 1–2000 requests and 1–96 concurrent clients.')
const db=openState()
const keys=freshKeys()
const gateway=createGateway({db,keys,manual:true,capacity:128,rate:100_000,timeoutMs:60_000,
  textBackend:async s=>{await delay(2);return 'text:'+s}})
const start=await gateway.listen()
const members=Array.from({length:8},(_,i)=>gateway.identities.add('member'+i))
const durations=[]
let issued=0,answered=0,checks=0,stop=false
const controller=new AbortController()
const timeout=setTimeout(()=>controller.abort(),120_000)
async function post(path,key,body) {
  const r=await loopbackRequest(start+path,{method:'POST',headers:{authorization:'Bearer '+key,'content-type':'application/json'},
    body:JSON.stringify(body),signal:controller.signal})
  assert.equal(r.status,200)
  return r.json()
}
const tool=async(name,args)=> {
  const r=await post('/mcp',keys.mcp,{jsonrpc:'2.0',id:++checks,method:'tools/call',params:{name,arguments:args}})
  assert.ok(!r.error && !r.result.isError)
  return r.result.structuredContent
}
async function worker() {
  while (!stop) {
    const job=await tool('claim_job',{})
    if(!job.available) {await delay(2);continue}
    assert.match(job.text,/^owner-/)
    await tool('complete_job',{job_id:job.job_id,claim_token:job.claim_token,text:'dot:'+job.text})
    answered++
  }
}
async function client() {
  while(issued<n){
    const i=issued++
    const personal=i%2===0
    const text=(personal?'owner-':'member-')+i
    const before=performance.now()
    const result=await post('/v1/responses',personal?keys.owner:members[Math.floor(i/2)%members.length],{
      model:personal?'dot':'text',input:text,store:false,
    })
    durations.push(performance.now()-before)
    assert.equal(result.output[0].content[0].text,(personal?'dot:':'text:')+text)
  }
}
const began=performance.now()
const watcher=worker().catch(e=>{controller.abort();throw e})
const clients=Promise.all(Array.from({length:concurrency},client)).finally(()=>{stop=true})
try {
  await Promise.all([watcher,clients])
  const elapsed=performance.now()-began
  durations.sort((a,b)=>a-b)
  const percentile=p=>Math.round(durations[Math.ceil(p*n)-1])
  assert.equal(answered,Math.ceil(n/2))
  assert.equal(durations.length,n)
  assert.equal(db.prepare('SELECT count(*) AS n FROM jobs').get().n,answered)
  console.log(JSON.stringify({fixture:'loopback HTTP, simulated workers, SQLite in memory',
    node:process.version,clients:concurrency, requests:n, personalJobs:answered, memberRequests:n-answered,
    verified:n,ms:Math.round(elapsed),p50_ms:percentile(.5),p95_ms:percentile(.95)},null,2))
} finally {
  stop=true
  controller.abort()
  clearTimeout(timeout)
  await Promise.allSettled([watcher,clients])
  await gateway.close()
  db.close()
}
