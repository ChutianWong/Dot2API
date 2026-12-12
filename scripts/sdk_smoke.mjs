// Optional: run from a scratch directory with the official openai package installed.
import {createRequire} from 'node:module'
import path from 'node:path'
import assert from 'node:assert/strict'
import {setTimeout as delay} from 'node:timers/promises'
import {freshKeys,openState} from '../src/state.mjs'
import {createGateway} from '../src/server.mjs'
import {loopbackRequest} from '../src/loopback.mjs'

const {OpenAI}=createRequire(path.join(process.cwd(),'package.json'))('openai')
const keys=freshKeys()
const db=openState()
const app=createGateway({db,keys,manual:true})
const url=await app.listen()
const client=new OpenAI({apiKey:keys.owner,baseURL:url+'/v1',timeout:8000,maxRetries:0,fetch:loopbackRequest})
let id=0
async function tool(name,args){
  const r=await loopbackRequest(url+'/mcp',{method:'POST',headers:{authorization:'Bearer '+keys.mcp,'content-type':'application/json'},
    body:JSON.stringify({jsonrpc:'2.0',id:++id,method:'tools/call',params:{name,arguments:args}})})
  assert.equal(r.status,200)
  const {result}=await r.json()
  assert.ok(!result.isError)
  return result.structuredContent
}
async function answer(input) {
  for(let i=0;i<80;i++){
    const job=await tool('claim_job',{})
    if(job.available){
      assert.equal(job.text,input)
      return tool('complete_job',{job_id:job.job_id,claim_token:job.claim_token,text:'echo '+input})
    }
    await delay(20)
  }
  throw Error('Missing fixture job')
}
try {
  assert.deepEqual((await client.models.list()).data.map(x=>x.id),['dot'])
  for(const kind of ['chat','responses'])for(const stream of [false,true]){
    const input=kind+' '+stream+' 🚀'
    async function run(){
      let text=''
      if(kind==='chat'){
        const r=await client.chat.completions.create({model:'dot',messages:[{role:'user',content:input}],stream})
        if(!stream) return r.choices[0].message.content
        for await(const part of r) text+=part.choices[0].delta.content??''
      }else{
        const r=await client.responses.create({model:'dot',input,stream})
        if(!stream) return r.output_text
        for await(const part of r) if(part.type==='response.output_text.delta')text+=part.delta
      }
      return text
    }
    const [result]=await Promise.all([run(),answer(input)])
    assert.equal(result,'echo '+input)
    console.log('OpenAI Node SDK '+kind+' stream='+stream+' passed')
  }
} finally {
  await app.close()
  db.close()
}
