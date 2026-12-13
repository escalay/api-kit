import { execFileSync } from 'node:child_process'
import { Pool } from 'pg'
import { initializeJobs, type Target } from '../src/kit/jobs/index.js'
import { switchRuntime, type Deployment } from '../src/kit/jobs/switch.js'
import { cloudflare, hyperdrive } from './cloudflare.js'

const target = process.argv[2]
if (target !== 'docker' && target !== 'cloudflare') throw new Error('Choose docker or cloudflare')
const env = process.env
function need(key: string) {
  const value = env[key]
  if (!value) throw new Error('Set ' + key)
  return value
}
const database = need('DATABASE_URL')
const revision = env.REVISION ?? execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
if (!/^[a-zA-Z0-9._-]{1,120}$/.test(revision)) throw new Error('Invalid REVISION')
env.REVISION = revision
env.APP_IMAGE ??= '__name__:' + revision
const url = (key: string) => {
  const v = new URL(need(key))
  if (
    v.username ||
    v.password ||
    v.origin + '/' !== v.href ||
    (v.protocol !== 'https:' && !(v.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(v.hostname)))
  )
    throw new Error('Use an HTTPS origin for ' + key)
  return v.origin
}
const publicUrl = url('PUBLIC_ORIGIN')
const origins = {
  docker: env.DOCKER_ORIGIN ? url('DOCKER_ORIGIN') : 'http://127.0.0.1:' + (env.APP_PORT ?? 4400),
  cloudflare: env.CLOUDFLARE_ORIGIN ? url('CLOUDFLARE_ORIGIN') : undefined,
}
const routeHook = env.ROUTE_HOOK
if (!routeHook) need('ROUTER_TOKEN')
const worker = env.WORKER_NAME ?? '__name__'
if (!/^[a-z0-9-]+$/.test(worker)) throw new Error('Invalid WORKER_NAME')
const run = (file: string, args: string[]) => execFileSync(file, args, { stdio: 'inherit', timeout: 900_000 })
const db = new Pool({ connectionString: database, max: 3, connectionTimeoutMillis: 10000 })
const host: Deployment = {
  async prepare(to) {
    if (!origins[to]) throw new Error('Supply a destination origin')
    if (env.DEPLOY_HOOK) {
      run(env.DEPLOY_HOOK, ['prepare', to])
      return
    }
    run('pnpm', ['run', 'migrations', '--apply-postgres'])
    if (to === 'docker') {
      run('docker', ['compose', 'up', '-d', '--build', 'app', 'runner'])
      return
    }
    env.HYPERDRIVE_ID = await hyperdrive(database, worker)
    run('pnpm', ['run', 'deploy:env'])
  },
  async probe(to, via) {
    const origin = via === 'public' ? publicUrl : origins[to]
    if (!origin) throw new Error('Missing origin')
    for (let attempt = 0; attempt < 30; attempt++) {
      try {
        const r = await fetch(origin + '/_kit/health', {
          redirect: 'error',
          cache: 'no-store',
          signal: AbortSignal.timeout(4000),
        })
        const state = (await r.json()) as { ok?: boolean; runtime?: Target; revision?: string; database?: string }
        if (
          r.ok &&
          state.ok &&
          state.runtime === to &&
          state.database === identity &&
          (to !== target || state.revision === revision)
        )
          return
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, 1000))
    }
    throw new Error('Failed ' + via + ' probe for ' + to)
  },
  async route(to) {
    if (routeHook) run(routeHook, [to, origins[to] ?? ''])
    else run(process.execPath, ['scripts/route.mjs', to])
  },
  async stop(from) {
    if (env.DEPLOY_HOOK) {
      run(env.DEPLOY_HOOK, ['stop', from])
      return
    }
    if (from === 'docker') {
      run('docker', ['compose', 'stop', 'app', 'runner'])
      return
    }
    const script = '/workers/scripts/' + worker
    await cloudflare(script + '/schedules', 'PUT', [])
    await cloudflare(script + '/subdomain', 'POST', { enabled: false, previews_enabled: false })
  },
}
let identity: string
const session = await db.connect()
try {
  const { rows } = await session.query("select pg_try_advisory_lock(hashtext('kit:deployment')) as locked")
  if (!rows[0].locked) throw new Error('Deployment in progress')
  await initializeJobs(db, target)
  const {
    rows: [state],
  } = await db.query('select active,identity from kit_runtime where singleton')
  identity = state.identity
  if (state.active !== target && !origins[state.active as Target])
    throw new Error('Supply the previous origin for rollback')
  if (!env.DEPLOY_HOOK && state.active === 'cloudflare' && target === 'docker') {
    need('CLOUDFLARE_API_TOKEN')
    need('CLOUDFLARE_ACCOUNT_ID')
  }
  const result = await switchRuntime(db, host, target, { timeoutMs: Number(env.DRAIN_TIMEOUT_MS ?? 300000) })
  console.log('Verified ' + result.target + ' at ' + publicUrl + ' revision ' + revision)
} finally {
  session.release(true)
  await db.end()
}
