import { Fault, invalid, overloaded } from './http.mjs'
import { loopbackRequest } from './loopback.mjs'

const unavailable = () => new Fault(503, 'text_unavailable', 'The independent text service is unavailable.')
const badOutput = () => new Fault(502, 'text_invalid_reply', 'The text service returned no usable text.')

// Intentionally no configurable request headers, remote URLs, model overrides,
// credentials, conversation handles, or fallback to the personal connector.
export function createTextBackend({ endpoint, model, concurrency = 4, timeoutMs = 60_000, request = loopbackRequest } = {}) {
  if (!endpoint && !model) return null
  const url = new URL(endpoint)
  if (url.protocol !== 'http:' || !['127.0.0.1','[::1]'].includes(url.hostname) ||
      !url.port || url.search || url.hash || url.username || url.password ||
      !['/api/generate','/v1/chat/completions'].includes(url.pathname)) {
    throw Error('Choose a loopback HTTP text endpoint with an explicit port and a supported path.')
  }
  if (typeof model !== 'string' || !model.trim() || model.length > 200) throw Error('Choose a local text model.')
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 256) throw Error('Invalid text concurrency.')
  const ollama = url.pathname === '/api/generate'
  if (ollama && /(:cloud|-cloud)(?:$|:)/i.test(model)) throw Error('Use a local model for the text backend.')
  let active = 0
  return async function textOnly(text, signal) {
    if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > 65_536) throw invalid('Invalid text.')
    if (active >= concurrency) throw overloaded()
    active++
    const deadline = AbortSignal.timeout(timeoutMs)
    try {
      const body = ollama
        ? { model, prompt:text, stream:false }
        : { model, messages:[{role:'user', content:text}], stream:false, store:false, tool_choice:'none' }
      const result = await request(url, {
        method:'POST', redirect:'error', credentials:'omit',
        headers:{'content-type':'application/json','accept':'application/json'},
        signal: signal ? AbortSignal.any([signal,deadline]) : deadline,
        body: JSON.stringify(body)
      })
      if (!result.ok || !result.body) {
        await result.body?.cancel()
        throw unavailable()
      }
      const chunks = []
      let length = 0
      for await (const chunk of result.body) {
        length += chunk.byteLength
        if (length > 512 * 1024) throw badOutput()
        chunks.push(chunk)
      }
      const data = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      const choice = data?.choices?.[0]
      const message = choice?.message
      if (data?.error || data?.tool_calls || data?.function_call || message?.tool_calls || message?.function_call ||
          (ollama ? data?.done !== true || data?.done_reason === 'length'
            : data?.choices?.length !== 1 || choice?.finish_reason !== 'stop' || message?.role !== 'assistant')) {
        throw badOutput()
      }
      const output = ollama ? data.response : message.content
      if (typeof output !== 'string' || !output.trim() || Buffer.byteLength(output) > 65_536) throw badOutput()
      return output
    } catch (e) {
      if (e instanceof Fault) throw e
      if (deadline.aborted) throw new Fault(504,'text_timeout','The text service timed out.')
      throw unavailable()
    } finally { active-- }
  }
}
