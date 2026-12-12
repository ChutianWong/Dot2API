import test from 'node:test'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import http from 'node:http'
import {createTextBackend} from '../src/text.mjs'

const options = {endpoint:'http://127.0.0.1:8080/v1/chat/completions',model:'local-chat'}
const success = {choices:[{message:{role:'assistant',content:'Local answer'},finish_reason:'stop'}]}
test('the text backend is opt-in and accepts a fixed loopback provider only',()=>{
  assert.equal(createTextBackend(),null)
  for(const endpoint of ['https://provider.example/v1/chat/completions','http://localhost:9000/api/generate',
    'http://127.0.0.1:9000/private','http://[::1]:9090/api/generate?x=1','http://user@127.0.0.1:7000/api/generate']){
    assert.throws(()=>createTextBackend({...options,endpoint}))
  }
  assert.throws(()=>createTextBackend({model:'private:cloud',endpoint:'http://127.0.0.1:11434/api/generate'}))
})

test('loopback transport sends one user input without any member credentials, history or tool declarations',async t=>{
  const received=[]
  const provider=http.createServer(async(req,res)=>{
    const chunks=[]
    for await(const c of req)chunks.push(c)
    received.push({body:JSON.parse(Buffer.concat(chunks).toString()),headers:req.headers})
    res.writeHead(200,{'content-type':'application/json'})
    res.end(JSON.stringify(req.url==='/api/generate' ? {done:true,response:'Example',context:[1,2,3]} : success))
  })
  provider.listen(0,'127.0.0.1')
  await once(provider,'listening')
  t.after(()=>new Promise(resolve=>provider.close(resolve)))
  const base='http://127.0.0.1:'+provider.address().port
  const ollama=createTextBackend({...options,endpoint:base+'/api/generate'})
  const compat=createTextBackend({...options,endpoint:base+'/v1/chat/completions'})
  assert.equal(await ollama('one'),'Example')
  assert.equal(await ollama('two'),'Example')
  assert.equal(await compat('three'),'Local answer')
  assert.deepEqual(received[1].body,{model:'local-chat',prompt:'two',stream:false})
  assert.deepEqual(received[2].body,{model:'local-chat',messages:[{role:'user',content:'three'}],stream:false,store:false,tool_choice:'none'})
  for (const entry of received) {
    assert.equal(entry.headers.authorization,undefined)
    assert.equal(entry.headers.cookie,undefined)
  }
})

test('a provider returning actions, incomplete output, huge strings or errors fails closed',async()=>{
  for (const reply of [
    {choices:[{message:{role:'assistant',content:'mixed',tool_calls:[{}]},finish_reason:'stop'}]},
    {choices:[{message:{role:'assistant',content:'partial'},finish_reason:'length'}]},
    {choices:[{message:{role:'assistant',content:'x'.repeat(65537)},finish_reason:'stop'}]},
    {choices:[{message:{role:'user',content:'not an answer'},finish_reason:'stop'}]},
    {error:{message:'do not echo'},...success},{...success,tool_calls:[]}, {data:'a'.repeat(550000)}]){
    const f=createTextBackend({...options,request:async()=>Response.json(reply)})
    await assert.rejects(f('example'),{code:'text_invalid_reply'})
  }
  const offline=createTextBackend({...options,request:async()=>{throw Error('sensitive backend details')}})
  await assert.rejects(offline('example'),e=>e.status===503&&!e.message.includes('sensitive'))
})

test('requests beyond the cap fail promptly, a cancelled call releases its slot',async()=>{
  const f=createTextBackend({...options,concurrency:1,request:async(_,init)=>{
    assert.equal(init.redirect,'error')
    if(!init.signal.aborted)await once(init.signal,'abort')
    throw Error('cancelled')
  }})
  const controller=new AbortController()
  const pending=f('one',controller.signal)
  await assert.rejects(f('two'),{status:429})
  controller.abort()
  await assert.rejects(pending,{status:503})
  await assert.rejects(f('three',controller.signal),{status:503})
})
