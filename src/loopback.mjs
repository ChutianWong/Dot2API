import http from 'node:http'
import { Readable } from 'node:stream'

// Never use the global fetch dispatcher or http.globalAgent for private local
// traffic. In Node versions supporting NODE_USE_ENV_PROXY either can inherit an
// HTTP proxy. This dedicated agent has no proxy and targets literal IPs only.
const local = new http.Agent({ keepAlive:true, proxyEnv:{}, maxFreeSockets:16 })

export function loopbackRequest(target, {method = 'GET', headers = {}, body, signal} = {}) {
  const url = new URL(target)
  if (url.protocol !== 'http:' || !['127.0.0.1','[::1]'].includes(url.hostname) ||
      !url.port || url.username || url.password) throw Error('A loopback HTTP endpoint is required.')
  const cleanHeaders = new Headers(headers)
  for (const key of ['host','proxy-authorization','proxy-connection','transfer-encoding']) cleanHeaders.delete(key)
  if (body != null) {
    if (typeof body !== 'string' && !Buffer.isBuffer(body)) throw Error('Buffered request body required.')
    cleanHeaders.set('content-length',String(Buffer.byteLength(body)))
  }
  return new Promise((resolve,reject) => {
    const req=http.request(url,{
      agent:local, method, headers:Object.fromEntries(cleanHeaders), signal,
    }, incoming=>{
      const status = incoming.statusCode
      if (status >= 300 && status < 400) {
        incoming.destroy()
        return reject(Error('Local redirect refused.'))
      }
      const none = status === 204 || status === 205 || method === 'HEAD'
      try {
        if (none) incoming.resume()
        resolve(new Response(none ? null : Readable.toWeb(incoming), {status,headers:incoming.headers}))
      } catch (e) {
        incoming.destroy()
        reject(e)
      }
    })
    req.on('error',reject)
    req.end(body)
  })
}
