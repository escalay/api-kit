const target = process.argv[2]
if (target !== 'docker' && target !== 'cloudflare') throw new Error('Invalid target')
const origin = new URL(process.env.PUBLIC_ORIGIN)
if (origin.protocol !== 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname))
  throw new Error('Use HTTPS for the router')
if (!process.env.ROUTER_TOKEN) throw new Error('Missing ROUTER_TOKEN')
const r = await fetch(new URL('/_kit/route/' + target, origin), {
  method: 'PUT',
  headers: { authorization: 'Bearer ' + process.env.ROUTER_TOKEN },
  redirect: 'error',
  signal: AbortSignal.timeout(15000),
})
if (r.status !== 204) throw new Error('Route change failed with HTTP ' + r.status)
