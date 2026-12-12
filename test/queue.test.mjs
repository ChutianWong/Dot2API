import test from 'node:test'
import assert from 'node:assert/strict'
import {randomBytes} from 'node:crypto'
import {mkdtempSync,readFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {openState,initialize,readKeys,principals} from '../src/state.mjs'
import {createQueue} from '../src/queue.mjs'
import {demo} from '../src/demo.mjs'

function setup(t, config={}) {
  const db=openState()
  t.after(()=>db.close())
  let clock=100
  return {db,advance:ms=>clock+=ms,q:createQueue({db,key:randomBytes(32),now:()=>clock,...config})}
}

test('demo uses verified events and HTTP for one owner and one member', async()=>{
  const output=[]
  await demo(line=>output.push(line))
  assert.equal(output.length,4)
  assert.match(output.at(-1),/Member text stayed separate/)
})

test('first-in first-out with a single active claim, replay-safe completion and cancellation',t=>{
  const {q}=setup(t)
  const {id:a}=q.enqueue('a','1')
  const {id:b}=q.enqueue('b','2')
  assert.equal(q.claim(b).available,false)
  const first=q.claim(a)
  assert.equal(first.text,'a')
  assert.equal(q.claim(a).available,false)
  assert.equal(q.claim().available,false)
  assert.throws(()=>q.finish(a,'another','wrong'),{status:409})
  q.finish(a,first.claim_token,'answer a')
  q.finish(a,first.claim_token,'answer a')
  assert.throws(()=>q.finish(a,first.claim_token,'different'),{status:409})
  assert.equal(q.inspect(a).text,'answer a')
  const second=q.claim()
  assert.equal(second.text,'b')
  assert.equal(second.job_id,b)
  q.cancel(b)
  assert.equal(q.cancel(b).status,'cancelled')
  assert.throws(()=>q.finish(b,second.claim_token,'late'),{status:409})
  assert.equal(q.summary().pending,0)
})

test('the queue is bounded and matching retries are allowed even at capacity',t=>{
  const {q}=setup(t,{capacity:1,maxRows:2})
  const a=q.enqueue('a','sample')
  assert.deepEqual(q.enqueue('a','sample'),{id:a.id,reused:true})
  assert.throws(()=>q.enqueue('b','sample'),{code:'idempotency_conflict'})
  assert.throws(()=>q.enqueue('b'),{status:429})
  q.cancel(a.id)
  q.cancel(q.enqueue('b').id)
  assert.throws(()=>q.enqueue('c'),{status:429})
})

test('expiry removes pending input and never hands the same request to another worker',t=>{
  const {q,advance,db}=setup(t,{timeoutMs:1000,retentionMs:2000})
  const a=q.enqueue('first')
  const lease=q.claim()
  advance(500)
  const b=q.enqueue('next')
  advance(501)
  assert.equal(q.inspect(a.id).status,'expired')
  assert.equal(db.prepare('select payload from jobs where id=?').get(a.id).payload,null)
  assert.throws(()=>q.finish(a.id,lease.claim_token,'late'),{status:409})
  assert.equal(q.claim().job_id,b.id)
  advance(2001)
  assert.throws(()=>q.inspect(a.id),{status:404})
  assert.equal(q.inspect(b.id).status,'expired')
})

test('the authenticated payload is bound to the job and phase',t=>{
  const {q,db}=setup(t)
  const a=q.enqueue('first')
  const b=q.enqueue('next')
  db.prepare('update jobs set payload=(select payload from jobs where id=?) where id=?').run(b.id,a.id)
  assert.throws(()=>q.claim())
  assert.equal(q.inspect(a.id).status,'queued')
})

test('restarting keeps claims, finished answers, enrollment and encrypted job content',t=>{
  const dir=mkdtempSync(join(tmpdir(),'dot2api-test-'))
  let db
  t.after(()=>{db?.close();rmSync(dir,{recursive:true,force:true})})
  initialize(dir)
  const keys=readKeys(dir)
  assert.throws(()=>initialize(dir),{code:'EEXIST'})
  assert.deepEqual(readKeys(dir),keys)
  const create=()=>{
    db=openState(dir)
    return createQueue({db,key:Buffer.from(keys.encryption,'base64url')})
  }
  let q=create()
  const member=principals(db,keys).add('fixture')
  const a=q.enqueue('secret-example-text','dedup-marker')
  const lease=q.claim()
  db.close()
  q=create()
  assert.equal(q.claim().available,false)
  q.finish(a.id,lease.claim_token,'private-answer-marker')
  assert.equal(q.inspect(a.id).text,'private-answer-marker')
  q.enqueue('secret-unclaimed-input')
  assert.equal(principals(db,keys).resolve(member).model,'text')
  db.close()
  db=null
  const bytes=readFileSync(join(dir,'queue.sqlite'))
  for (const x of ['secret-example-text','private-answer-marker','secret-unclaimed-input','dedup-marker',lease.claim_token,member])
    assert.equal(bytes.includes(x),false)
  q=create()
  assert.equal(q.inspect(a.id).text,'private-answer-marker')
  assert.equal(q.claim().text,'secret-unclaimed-input')
})
