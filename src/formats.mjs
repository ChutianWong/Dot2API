import { identifier, invalid, only, denied } from './http.mjs'

const inputError = () => invalid('Send one user text input. History, files, tools and system messages are not supported.')

function readText(content, type) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content) || content.length !== 1) throw inputError()
  const part = content[0]
  only(part,['type','text'])
  if (part.type !== type || typeof part.text !== 'string') throw inputError()
  return part.text
}

// Both credentials are deliberately limited to a single text input. The gateway
// cannot reset any context the owner's actual Dot maintains on its own.
export function parseInput(kind, body, model) {
  const field = kind === 'chat' ? 'messages' : 'input'
  only(body, kind === 'job' ? ['input'] : [field,'model','stream','store'])
  if (kind !== 'job' && body.model !== model) throw denied()
  if (body.stream !== undefined && typeof body.stream !== 'boolean') throw invalid('stream must be a boolean.')
  if (body.store !== undefined && body.store !== false) throw invalid('Only store=false is accepted.')
  const input = body[field]
  let text
  if (field === 'input' && typeof input === 'string') {
    text = input
  } else {
    if (kind === 'job' || !Array.isArray(input) || input.length !== 1) throw inputError()
    const item = input[0]
    only(item, kind === 'chat' ? ['role','content'] : ['role','content','type'])
    if (item.role !== 'user' || (item.type !== undefined && item.type !== 'message')) throw inputError()
    text = readText(item.content,kind === 'chat' ? 'text' : 'input_text')
  }
  if (!text.trim() || Buffer.byteLength(text) > 65_536) throw inputError()
  return { text, stream: body.stream === true }
}

function event(res, name, data) {
  if (!res.destroyed && !res.writableEnded) res.write((name ? 'event: ' + name + '\n' : '') + 'data: ' + JSON.stringify(data) + '\n\n')
}

export function startStream(res) {
  res.writeHead(200, {
    'content-type':'text/event-stream; charset=utf-8',
    'cache-control':'no-store, no-transform',
    'x-accel-buffering':'no',
  })
  res.write(': connected\n\n')
  const interval = setInterval(() => {
    if (!res.writableNeedDrain && !res.destroyed) res.write(': waiting\n\n')
  }, 12_000)
  interval.unref()
  res.once('close', () => clearInterval(interval))
  return () => clearInterval(interval)
}

export function streamError(res, kind, body) {
  if (kind === 'responses') {
    event(res, 'error', {type:'error', sequence_number:0, code:body.error.code, message:body.error.message, param:null})
  } else event(res, '', body)
  res.end()
}

export function deliver(res, kind, model, text, stream, json) {
  const created = Math.floor(Date.now()/1000)
  if (kind === 'chat') {
    const base = {id:identifier('chatcmpl'), created, model}
    if (!stream) return json(res,200,{...base, object:'chat.completion',choices:[
      {index:0,message:{role:'assistant',content:text},finish_reason:'stop'}]})
    const part = (delta, reason=null) => event(res,'',{...base,object:'chat.completion.chunk',
      choices:[{index:0,delta,finish_reason:reason}]})
    part({role:'assistant',content:text})
    part({},'stop')
    res.end('data: [DONE]\n\n')
    return
  }
  const msg = {id:identifier('msg'),type:'message',role:'assistant',status:'completed',
    content:[{type:'output_text',text,annotations:[]}]}
  const response = {id:identifier('resp'),object:'response',created_at:created,model,status:'completed',output:[msg],
    error:null,incomplete_details:null,tools:[],tool_choice:'none',usage:null}
  if (!stream) return json(res,200,response)

  let sequence = 0
  const emit = (type,extra) => event(res,type,{type,sequence_number:sequence++,...extra})
  const pending = {...response,status:'in_progress',output:[]}
  const at = {output_index:0,item_id:msg.id,content_index:0}
  emit('response.created',{response:pending})
  emit('response.in_progress',{response:pending})
  emit('response.output_item.added',{output_index:0,item:{...msg,status:'in_progress',content:[]}})
  emit('response.content_part.added',{...at,part:{...msg.content[0],text:''}})
  emit('response.output_text.delta',{...at,delta:text,logprobs:[]})
  emit('response.output_text.done',{...at,text,logprobs:[]})
  emit('response.content_part.done',{...at,part:msg.content[0]})
  emit('response.output_item.done',{output_index:0,item:msg})
  emit('response.completed',{response})
  res.end()
}
