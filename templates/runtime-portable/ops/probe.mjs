const origin = new URL(process.env.PUBLIC_ORIGIN)
const expected = process.argv[2]
const health = await fetch(new URL('/_kit/health', origin), {
  signal: AbortSignal.timeout(8000),
  redirect: 'error',
  cache: 'no-store',
})
const result = await health.json()
if (
  !health.ok ||
  !result.ok ||
  !['docker', 'cloudflare'].includes(result.runtime) ||
  !result.revision ||
  (expected && result.runtime !== expected)
)
  throw new Error('Public runtime unavailable')
const web = await fetch(new URL('/app/', origin), { signal: AbortSignal.timeout(8000), redirect: 'error' })
if (!web.ok || !web.headers.get('content-type')?.includes('text/html') || !(await web.text()).includes('/app/assets/'))
  throw new Error('Browser bundle unavailable')
console.log(result.runtime, result.revision)
