#!/usr/bin/env node
import { initialize, openState, principals, readKeys, stateHome } from '../src/state.mjs'
import { createTextBackend } from '../src/text.mjs'
import { createGateway } from '../src/server.mjs'
import { demo } from '../src/demo.mjs'
import { createOAuth } from '../src/oauth.mjs'
import { loopbackRequest } from '../src/loopback.mjs'

const help = [
  'Dot2API · self-hosted personal Dot bridge',
  '',
  '  node bin/dot2api.mjs demo                    Run a simulated round trip and exit',
  '  node bin/dot2api.mjs init                    Create private keys once',
  '  node bin/dot2api.mjs serve                   Start on 127.0.0.1:8787',
  '  node bin/dot2api.mjs doctor                  Check the local owner connection',
  '  node bin/dot2api.mjs ask "Hello"             Send one request to your Dot',
  '  node bin/dot2api.mjs key owner|mcp|pair      Show one private credential',
  '  node bin/dot2api.mjs member add LABEL        Issue a text-only key once',
  '  node bin/dot2api.mjs member list             List member labels',
  '  node bin/dot2api.mjs member revoke LABEL     Revoke a text-only key',
  '  node bin/dot2api.mjs disconnect              Revoke OAuth grants and webhook subscriptions',
  '',
  'See README.md for setup. Do not copy private keys into prompts or issues.'
].join('\n')
const env = process.env
const csv = input => input?.split(',').map(s=>s.trim()).filter(Boolean) || []
const number = (name,def,min,max) => {
  const value=Number(env[name] ?? def)
  if (!Number.isSafeInteger(value) || value<min || value>max) throw Error('Invalid numeric setting: ' + name)
  return value
}
async function run([cmd,action,label,...args]) {
  process.umask(0o077)
  if (!cmd || cmd==='--help' || cmd==='help' || cmd==='-h') return console.log(help)
  if (args.length || (cmd!=='member' && label) || (!['member','key','ask'].includes(cmd) && action)) throw Error('Invalid arguments.')
  if (cmd==='demo') return demo()
  if (cmd==='init') {
    initialize()
    console.log('Private state created in ' + stateHome() + '. Run the key command to see a single credential.')
    return
  }
  if (!['serve','member','key','disconnect','doctor','ask'].includes(cmd)) throw Error('Unknown command. Run with --help.')
  const keys=readKeys()
  if (cmd==='key') {
    if (!['owner','pair','mcp'].includes(action)) throw Error('Choose owner, pair or mcp.')
    return console.log(keys[action])
  }
  if (cmd==='doctor' || cmd==='ask') {
    const checking=cmd==='doctor'
    if (!checking && !action?.trim()) throw Error('Provide one text argument.')
    const port=number('DOT2API_PORT',8787,1,65535)
    const url='http://127.0.0.1:'+port+(checking?'/v1/status':'/v1/responses')
    const res=await loopbackRequest(url,{
      method:checking?'GET':'POST',redirect:'error',
      headers:{authorization:'Bearer '+keys.owner,'content-type':'application/json'},
      signal:AbortSignal.timeout(checking?4000:(number('DOT2API_TIMEOUT_SECONDS',600,5,3600)+5)*1000),
      body:checking?undefined:JSON.stringify({input:action,model:'dot'})
    })
    const result=await res.json()
    if (!res.ok) {
      console.error('Dot2API: request declined (HTTP '+res.status+'). Run doctor and check your connection.')
      process.exitCode=1
      return
    }
    if (!checking) return console.log(result.output[0].content[0].text)
    console.log('Gateway reachable. OAuth '+(result.oauth?'on':'off')+'. Active subscriptions: '+result.subscriptions+
      '. Manual mode '+(result.manual?'on':'off')+'. Pending jobs: '+result.pending+'.')
    if (result.unverified_callback_host) console.log('Unverified callback hostname: '+JSON.stringify(result.unverified_callback_host)+
      '. Confirm independently before allowing it.')
    if (!result.ready) console.log('Dot is offline. Connect it before submitting a request.')
    return
  }
  const db=openState(stateHome())
  let listening=false
  try {
    if (cmd==='member') {
      const members=principals(db,keys)
      if (action==='list' && !label) return console.log(members.list().join('\n'))
      if (action==='add' && label) return console.log(members.add(label))
      if (action==='revoke' && label) {
        if (!members.remove(label)) throw Error('No matching member.')
        return console.log('Member revoked.')
      }
      throw Error('Choose member add LABEL, member list or member revoke LABEL.')
    }
    const publicUrl=env.DOT2API_PUBLIC_URL || undefined
    const redirectUris=csv(env.DOT2API_REDIRECT_URIS)
    if (cmd==='disconnect') {
      if (!publicUrl || !redirectUris.length) throw Error('Use the same public URL and redirect URIs as your server.')
      const oauth=createOAuth({db,publicUrl,redirectUris,pairingSecret:keys.pair})
      oauth.revokeAll()
      if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='ev_subscriptions'").get()) {
        db.exec("DELETE FROM ev_subscriptions")
      }
      console.log('OAuth grants and webhook subscriptions removed. Static private keys are unchanged.')
      return
    }
    const textBackend=createTextBackend({
      endpoint:env.DOT2API_TEXT_ENDPOINT,model:env.DOT2API_TEXT_MODEL,
      concurrency:number('DOT2API_TEXT_CONCURRENCY',4,1,128)
    })
    const gateway=createGateway({
      db, keys, textBackend, publicUrl, redirectUris,
      manual:env.DOT2API_MANUAL==='1', callbackHosts:csv(env.DOT2API_CALLBACK_HOSTS),
      timeoutMs:number('DOT2API_TIMEOUT_SECONDS',600,5,3600)*1000,
      retentionMs:number('DOT2API_RETENTION_SECONDS',900,10,86400)*1000,
      capacity:number('DOT2API_CAPACITY',64,1,512),
      rate:number('DOT2API_RPM',60,1,3000)
    })
    const url=await gateway.listen(number('DOT2API_PORT',8787,0,65535))
    listening=true
    console.log('Listening on ' + url + ' · OAuth ' + (publicUrl ? 'configured' : 'off') +
      ' · local text ' + (textBackend ? 'configured' : 'off'))
    let closing=false
    const stop = async () => {
      if (closing) return
      closing=true
      await gateway.close()
      db.close()
    }
    process.once('SIGINT',stop)
    process.once('SIGTERM',stop)
  } finally { if (!listening) db.close() }
}

run(process.argv.slice(2)).catch(e=>{
  const known = {
    EEXIST:'State already exists. Existing keys were preserved.',
    EADDRINUSE:'Port in use. Set DOT2API_PORT to a free port.',
    ENOENT:'State missing. Run init first.',
    ERR_SQLITE_ERROR:'Check the database path and member labels.'
  }
  const msg = known[e.code] || (e instanceof SyntaxError ? 'Check your local configuration.' : 'Operation failed. Check --help and configuration.')
  console.error('Dot2API: ' + msg)
  process.exitCode=1
})
