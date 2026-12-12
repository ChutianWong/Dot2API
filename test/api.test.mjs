import test from 'node:test'
import assert from 'node:assert/strict'
import {randomBytes,createHash} from 'node:crypto'
import {setTimeout as delay} from 'node:timers/promises'
import {freshKeys,openState} from '../src/state.mjs'
import {createGateway} from '../src/server.mjs'

const chat = (model='dot',input='one')=>({model,messages:[{role:'user',content:input}]})
async function fixture(t, options={}) {
  const keys=freshKeys(), db=openState()
  const gateway=createGateway({db,keys,manual:true,...options})
  const base=await gateway.listen()
  t.after(async()=>{ await gateway.close(); db.close() })
  const member=gateway.identities.add('sam')
  const call = (path, token, body, overrides={})=>fetch(base+path,{
    method:body===undefined?'GET':'POST',
    headers:{'content-type':'application/json',...(token ? {authorization:'Bearer '+token}:{}),...overrides.headers},
    body:body===undefined ? undefined : JSON.stringify(body),signal:overrides.signal ?? AbortSignal.timeout(6000),
    redirect:'manual', ...overrides.options,
  })
  let id=0
  async function rpc(method,params={},token=keys.mcp, v2=false) {
    const reply=await call('/mcp',token,{jsonrpc:'2.0',id:++id,method,params},v2?{headers:{'mcp-protocol-version':'2026-07-28'}}:{})
    assert.equal(reply.status,200)
    const result=await reply.json()
    if (v2 && result.result) assert.equal(result.result.resultType,'complete')
    return result
  }
  async function tool(name,args={},token) {
    const value=await rpc('tools/call',{name,arguments:args},token,true)
    assert.ok(!value.error)
    return value.result
  }
  async function claim() {
    for(let i=0;i<60;i++) {
      const job=(await tool('claim_job')).structuredContent
      if (job.available) return job
      await delay(15)
    }
    throw Error('Expected a pending job')
  }
  const done=({job_id,claim_token},text)=>tool('complete_job',{job_id,claim_token,text})
  return {keys,owner:keys.owner,member,db,gateway,call,rpc,tool,claim,done,base}
}

test('no integration is enabled by default and health contains no credentials',async t=>{
  const {call,owner,member,keys}=await fixture(t,{manual:false})
  assert.deepEqual(await (await call('/healthz')).json(),{ok:true})
  for(const key of [undefined,keys.mcp,keys.pair,'unknown']){
    assert.equal((await call('/v1/models',key)).status,401)
  }
  for(const key of [undefined,owner,member,keys.pair])assert.equal((await call('/mcp',key,{})).status,401)
  assert.equal((await call('/v1/chat/completions',owner,chat())).status,503)
  assert.equal((await call('/v1/responses',member,{model:'text',input:'question'})).status,503)
  assert.equal((await call('/v1/status',owner).then(r=>r.json())).pending,0)
  assert.equal((await call('/v1/models',owner,undefined,{headers:{origin:'null'}})).status,403)
  assert.equal((await call('/v1/status?show=all',owner)).status,404)
})

test('members receive independent single-turn text and never touch the owner queue', async t=>{
  const seen=[]
  const {call,owner,member,gateway}=await fixture(t,{textBackend:async s=>{seen.push(s);return 'text answer'}})
  const b=gateway.identities.add('other')
  assert.deepEqual(await (await call('/v1/status',b)).json(),{model:'text',ready:true})
  assert.deepEqual((await (await call('/v1/models',member)).json()).data.map(x=>x.id),['text'])
  assert.deepEqual((await (await call('/v1/models',owner)).json()).data.map(x=>x.id),['dot'])
  const r=await call('/v1/chat/completions',member,chat('text','First'))
  assert.equal((await r.json()).choices[0].message.content,'text answer')
  assert.equal((await call('/v1/responses',b,{model:'text',input:'Second'})).status,200)
  assert.deepEqual(seen,['First','Second'])
  assert.equal((await call('/v1/chat/completions',b,chat('dot'))).status,403)
  assert.equal((await call('/v1/jobs',member,{input:'one'})).status,403)
  for(const path of ['/v1/jobs','/v1/jobs/job_example'])assert.equal((await call(path,member)).status,403)
  assert.equal((await (await call('/v1/status',owner)).json()).pending,0)
  gateway.identities.remove('sam')
  assert.equal((await call('/v1/models',member)).status,401)
})

test('no passthrough of caller state, app handles, tool declarations or unsupported conversation roles', async t=>{
  const {call,member,owner}=await fixture(t,{textBackend:async()=>assert.fail()})
  for(const key of ['admin','headers','previous_response_id','instructions','tools','connector_ids',
    'metadata','history','conversation','multi_agent','background','file_id','model_options','user','session','store']) {
    assert.equal((await call('/v1/responses',member,{model:'text',input:'hello',[key]:true})).status,400,key)
  }
  for(const messages of [[],[...chat().messages,...chat().messages],[{role:'developer',content:'sample'}],
    [{role:'user',content:[{type:'image_url'}]}],[{role:'user',content:'hi',tool_calls:[]}]]){
    assert.equal((await call('/v1/chat/completions',owner,{model:'dot',messages})).status,400)
  }
  assert.equal((await call('/v1/responses',member,{input:'x'.repeat(140000)})).status,413)
  assert.equal((await call('/v1/responses',member,{}, {headers:{'content-type':'text/plain'}})).status,415)
})

test('owner job lifecycle with idempotent retry, conflicting key, stale claim and cancellation',async t=>{
  const {owner,call,claim,done}=await fixture(t)
  const options={headers:{'idempotency-key':'step-1'}}
  const post=()=>call('/v1/jobs',owner,{input:'你好'},options)
  const created=await post()
  assert.equal(created.status,202)
  const row=await created.json()
  assert.equal(row.reused,false)
  assert.ok(!('input' in row))
  assert.equal((await (await post()).json()).id,row.id)
  assert.equal((await call('/v1/jobs',owner,{input:'new'},options)).status,409)
  const job=await claim()
  assert.equal(job.text,'你好')
  assert.equal((await done(job,'hello')).structuredContent.accepted,true)
  const path=created.headers.get('location')
  assert.equal((await (await call(path,owner)).json()).text,'hello')
  assert.equal((await call(path,owner,undefined,{options:{method:'DELETE'}})).status,409)
  const another=await call('/v1/jobs',owner,{input:'cancel'})
  const second=await claim()
  const cancelled=await call(another.headers.get('location'),owner,undefined,{options:{method:'DELETE'}})
  assert.equal((await cancelled.json()).status,'cancelled')
  assert.equal((await done(second,'late')).isError,true)
})

test('OpenAI-style JSON and event streams each receive exactly the matching text',async t=>{
  const {call,owner,claim,done}=await fixture(t)
  for(const stream of [false,true])for(const kind of ['chat/completions','responses']){
    const input=kind==='responses'?{model:'dot',input:'sample'}:chat()
    const received=call('/v1/'+kind,owner,{...input,stream})
    const lease=await claim()
    const answer='Line 1\nsecond · 你好'
    await done(lease,answer)
    const r=await received
    assert.equal(r.status,200)
    if(stream) {
      const chunks=(await r.text()).split('\n').filter(l=>l.startsWith('data: ')).map(l=>l.slice(6))
      if(kind==='responses'){
        const frames=chunks.map(x=>JSON.parse(x))
        assert.deepEqual(frames.map(x=>x.sequence_number),frames.map((_,i)=>i))
        assert.equal(frames.at(-1).type,'response.completed')
        assert.equal(frames.find(x=>x.type==='response.output_text.delta').delta,answer)
      } else {
        assert.equal(chunks.at(-1),'[DONE]')
        assert.equal(JSON.parse(chunks[0]).choices[0].delta.content,answer)
      }
    } else {
      const reply=await r.json()
      assert.equal(reply.output?.[0].content[0].text??reply.choices[0].message.content,answer)
      assert.ok(reply.usage==null)
    }
  }
})

test('reconnects share a job and a worker failure never becomes an empty successful answer',async t=>{
  const {call,owner,claim,done,tool}=await fixture(t)
  const options={headers:{'idempotency-key':'same-operation'}}
  const p=Array.from({length:10},()=>call('/v1/responses',owner,{input:'test',model:'dot'},options))
  const job=await claim()
  await done(job,'same answer')
  const responses=await Promise.all(p)
  assert.equal(new Set(responses.map(r=>r.headers.get('x-dot2api-job'))).size,1)
  for(const r of responses)assert.equal((await r.json()).output[0].content[0].text,'same answer')
  const pending=call('/v1/chat/completions',owner,chat())
  const {job_id,claim_token}=await claim()
  await tool('fail_job',{job_id,claim_token})
  const failed=await pending
  assert.equal(failed.status,502)
  assert.equal((await failed.json()).error.code,'job_failed')
})

test('SSE disconnect cancels unkeyed work, never retries a claimed operation',async t=>{
  const {call,owner,claim,done}=await fixture(t)
  const ctrl=new AbortController()
  const r=await call('/v1/responses',owner,{input:'sample',model:'dot',stream:true},{signal:ctrl.signal})
  const lease=await claim()
  ctrl.abort()
  await r.body.cancel().catch(()=>{})
  let state
  for(let i=0;i<40;i++){
    state=await (await call('/v1/jobs/'+lease.job_id,owner)).json()
    if(state.status==='cancelled')break
    await delay(10)
  }
  assert.equal(state.status,'cancelled')
  assert.equal((await done(lease,'late')).isError,true)
})

test('MCP legacy initialize and 2.0 discovery expose only the three job operations and one event', async t=>{
  const {rpc,call,keys}=await fixture(t)
  assert.equal((await rpc('initialize',{protocolVersion:'2025-11-25'})).result.protocolVersion,'2025-11-25')
  assert.deepEqual((await rpc('server/discover')).result.supportedVersions,['2026-07-28'])
  const list=(await rpc('tools/list',{},keys.mcp,true)).result.tools
  assert.deepEqual(list.map(t=>t.name),['claim_job','complete_job','fail_job'])
  assert.deepEqual((await rpc('events/list')).result.events.map(e=>e.name),['job.ready'])
  assert.equal((await rpc('foo')).error.code,-32601)
  assert.equal((await rpc('tools/call',{name:'unknown'})).error.code,-32602)
  assert.equal((await call('/mcp',keys.mcp,{jsonrpc:'2.0',method:'notifications/initialized'})).status,202)
  assert.equal((await call('/mcp',keys.mcp,{jsonrpc:'2.0',method:'tools/call',params:{name:'claim_job'}})).status,400)
})

test('real router accepts consent with an opaque origin, separates access from REST and revokes callbacks',async t=>{
  const issuer='https://owner.example.test', redirect='https://client.example.test/return'
  const {keys,owner,call,rpc,base}=await fixture(t,{manual:false,publicUrl:issuer,redirectUris:[redirect],
    callbackHosts:['receiver.example.test'], transport:async(_,init)=>({status:200,body:JSON.stringify({challenge:JSON.parse(init.body).challenge})})})
  const challenge=await call('/mcp',null,{})
  assert.match(challenge.headers.get('www-authenticate'),/resource_metadata=/)
  const reg=await call('/oauth/register',null,{redirect_uris:[redirect],token_endpoint_auth_method:'none'})
  assert.equal(reg.status,201)
  const {client_id}=await reg.json()
  const verifier=randomBytes(48).toString('base64url')
  const resource=issuer+'/mcp'
  const params={client_id,redirect_uri:redirect,resource,scope:'mcp:dot',response_type:'code',state:'test-state',
    code_challenge_method:'S256',code_challenge:createHash('sha256').update(verifier).digest('base64url')}
  const page=await call('/oauth/authorize?'+new URLSearchParams(params))
  const cookie=page.headers.get('set-cookie').split(';')[0]
  const nonce=(await page.text()).match(/name="nonce" value="([\w-]+)"/)[1]
  const form=(path,body,headers={})=>fetch(base+path,{method:'POST',headers,body:new URLSearchParams(body),redirect:'manual'})
  const consent=await form('/oauth/authorize',{nonce,pairing_code:keys.pair,decision:'allow'},{origin:'null',cookie,'sec-fetch-site':'same-origin'})
  assert.equal(consent.status,303)
  const code=new URL(consent.headers.get('location')).searchParams.get('code')
  const token=await form('/oauth/token',{grant_type:'authorization_code',client_id,code,redirect_uri:redirect,resource,code_verifier:verifier})
  const {access_token}=await token.json()
  assert.ok(access_token)
  assert.equal((await call('/v1/status',access_token)).status,401)
  const sub=await rpc('events/subscribe',{name:'job.ready',arguments:{},delivery:{mode:'webhook',
    url:'https://receiver.example.test/notify',secret:'whsec_'+randomBytes(32).toString('base64')}},access_token)
  assert.ok(sub.result.id)
  assert.equal((await (await call('/v1/status',owner)).json()).subscriptions,1)
  await form('/oauth/revoke',{client_id,token:access_token})
  assert.equal((await call('/mcp',access_token,{})).status,401)
  assert.equal((await (await call('/v1/status',owner)).json()).subscriptions,0)
  assert.equal((await call('/v1/jobs',owner,{input:'example'})).status,503)
})
