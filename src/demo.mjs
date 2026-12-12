// Real loopback HTTP, no external traffic or stored credentials.
// The simulated connector echoes input instead of invoking a model.
import assert from 'node:assert/strict'
import {createHmac,randomBytes} from 'node:crypto'
import {freshKeys,openState} from './state.mjs'
import {createGateway} from './server.mjs'
import {loopbackRequest} from './loopback.mjs'

export async function demo(write = console.log) {
  const keys=freshKeys()
  const db=openState()
  const secret=randomBytes(32)
  let seq=0, events=0
  const host='receiver.example.test'
  let base
  async function post(path, bearer, body) {
    const response=await loopbackRequest(base + path,{method:'POST',
      headers:{authorization:'Bearer '+bearer,'content-type':'application/json'},
      body:JSON.stringify(body), signal:AbortSignal.timeout(6000)})
    const data=await response.json()
    if (!response.ok) throw Error(data.error?.message || 'HTTP '+response.status)
    return data
  }
  async function rpc(method,params) {
    const response=await post('/mcp',keys.mcp,{jsonrpc:'2.0',id:++seq,method,params})
    if (response.error) throw Error(response.error.message)
    return response.result
  }
  async function tool(name,args) {
    const response=await rpc('tools/call',{name,arguments:args})
    if (response.isError) throw Error('Tool rejected')
    return response.structuredContent
  }
  async function transport(url,{headers,body}) {
    assert.equal(url,'https://'+host+'/inbox')
    const bytes=[headers['webhook-id'],headers['webhook-timestamp'],body].join('.')
    const signature=createHmac('sha256',secret).update(bytes).digest('base64')
    assert.equal(headers['webhook-signature'],'v1,'+signature)
    const event=JSON.parse(body)
    if (event.type==='verification') return {status:200,body:JSON.stringify({challenge:event.challenge})}
    assert.deepEqual(Object.keys(event.data),['job_id'])
    events++
    write('2/4  Signed job.ready delivered to the simulated Dot (ID only).')
    const job=await tool('claim_job',event.data)
    assert.ok(job.available)
    write('3/4  Simulated Dot claimed one job and returned a text reply.')
    await tool('complete_job',{job_id:job.job_id,claim_token:job.claim_token,text:'Demo echo: '+job.text})
    return {status:204,body:''}
  }

  const gateway=createGateway({db,keys,callbackHosts:[host],transport,
    textBackend: async text => 'Local echo: '+text,timeoutMs:5000})
  try {
    base=await gateway.listen()
    await rpc('events/subscribe',{name:'job.ready',arguments:{},delivery:{
      mode:'webhook',url:'https://'+host+'/inbox',secret:'whsec_'+secret.toString('base64')}})
    write('1/4  Local demo started. Signed callback verified. No real account or model.')
    const result=await post('/v1/chat/completions',keys.owner,{model:'dot',messages:[{role:'user',content:'Hello from Dot2API'}]})
    assert.equal(result.choices[0].message.content,'Demo echo: Hello from Dot2API')
    const member=gateway.identities.add('demo')
    const separate=await post('/v1/responses',member,{model:'text',input:'Private text'})
    assert.equal(separate.output[0].content[0].text,'Local echo: Private text')
    await assert.rejects(post('/v1/jobs',member,{input:'No access'}),/unavailable for this credential/)
    assert.equal(events,1)
    write('4/4  '+result.choices[0].message.content+'. Member text stayed separate. Personal queue denied.')
  } finally { await gateway.close(); db.close() }
}
