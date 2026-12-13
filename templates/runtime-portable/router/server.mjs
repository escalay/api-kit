import { createServer, request as http } from 'node:http'
import { request as https } from 'node:https'
import { createHash, timingSafeEqual } from 'node:crypto'
import { readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs'

const required = (key) => {
  const value = process.env[key]
  if (!value) throw new Error('Missing ' + key)
  return value
}
function origin(key) {
  const url = new URL(required(key))
  if (
    url.href !== url.origin + '/' ||
    (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]', 'app'].includes(url.hostname)))
  )
    throw new Error('Set a trusted origin for ' + key)
  return url
}
const destinations = { docker: origin('DOCKER_ORIGIN'), cloudflare: origin('CLOUDFLARE_ORIGIN') }
const token = Buffer.from(required('ROUTER_TOKEN_HASH'), 'hex')
if (token.length !== 32) throw new Error('Supply the SHA-256 digest of a random routing token')
const state = process.env.ROUTER_STATE || '.active-runtime'
let current = existsSync(state) ? readFileSync(state, 'utf8').trim() : undefined
if (current && !Object.hasOwn(destinations, current)) throw new Error('Invalid runtime state')
const server = createServer((req, res) => {
  const path = req.url
  if (!path?.startsWith('/') || path.startsWith('//') || path.includes('\\')) return res.writeHead(400).end()
  if (path === '/_kit/router-health')
    return res
      .writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      .end(JSON.stringify({ active: current ?? null }))
  if (path.startsWith('/_kit/route/')) {
    const auth = req.headers.authorization ?? ''
    if (
      req.method !== 'PUT' ||
      !auth.startsWith('Bearer ') ||
      !timingSafeEqual(createHash('sha256').update(auth.slice(7)).digest(), token)
    )
      return res.writeHead(403).end()
    const to = path.slice('/_kit/route/'.length)
    if (!Object.hasOwn(destinations, to)) return res.writeHead(400).end()
    try {
      writeFileSync(state + '.next', to, { mode: 0o600 })
      renameSync(state + '.next', state)
      current = to
      return res.writeHead(204, { 'cache-control': 'no-store' }).end()
    } catch {
      return res.writeHead(503).end()
    }
  }
  if (!current) return res.writeHead(503, { 'retry-after': '5' }).end()
  const selected = current
  const target = destinations[selected]
  const headers = { ...req.headers, host: target.host }
  for (const name of Object.keys(headers))
    if (
      name.startsWith('cf-') ||
      name.startsWith('x-forwarded-') ||
      ['forwarded', 'connection', 'upgrade', 'keep-alive', 'proxy-authorization', 'transfer-encoding'].includes(name)
    )
      delete headers[name]
  const request = target.protocol === 'https:' ? https : http
  const upstream = request(target, { path, method: req.method, headers, timeout: 90000 }, (reply) => {
    const outgoing = { ...reply.headers, 'x-kit-runtime': selected }
    delete outgoing.connection
    res.writeHead(reply.statusCode ?? 502, outgoing)
    reply.on('error', () => res.destroy()).pipe(res)
  })
  upstream.on('timeout', () => upstream.destroy())
  upstream.on('error', () => {
    if (!res.headersSent) res.writeHead(502)
    res.end()
  })
  res.on('close', () => {
    if (!res.writableEnded) upstream.destroy()
  })
  req.pipe(upstream)
})
server.listen(Number(process.env.PORT ?? 8080), '0.0.0.0')
