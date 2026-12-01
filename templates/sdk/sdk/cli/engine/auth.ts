/**
 * Sign-in: profiles per deployment in the user's config folder (file mode 0600), the browser on this computer
 * (authorization code with PKCE and a loopback redirect, RFC 8252) or the device code flow (RFC 8628) against the
 * kit's OAuth server, and tokens that refresh themselves. `<PREFIX>_URL`, `<PREFIX>_API_KEY` and
 * `<PREFIX>_PROFILE` override the file, for CI and agents without a browser.
 */
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, openSync, closeSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { hostname, homedir } from 'node:os'
import { join } from 'node:path'
import { CliError, EXIT } from './mcp.js'

export type Profile = { url: string; apiKey?: string; clientId?: string; accessToken?: string; refreshToken?: string; expiresAt?: number }
export type Profiles = { current?: string; profiles: Record<string, Profile> }

/** Where the app keeps its profiles: `$XDG_CONFIG_HOME/<app>`, `%APPDATA%\<app>` on Windows, else `~/.config/<app>`. */
export const configDirOf = (app: string, env: Record<string, string | undefined>, platform = process.platform) =>
  env.XDG_CONFIG_HOME ? join(env.XDG_CONFIG_HOME, app) : platform === 'win32' && env.APPDATA ? join(env.APPDATA, app) : join(homedir(), '.config', app)

/** A profile's default name: the deployment's host. */
export const profileNameOf = (url: string) => new URL(url).host

export const profileStore = (dir: string) => {
  const file = join(dir, 'profiles.json')
  const lock = join(dir, 'profiles.lock')
  const read = (): Profiles => {
    try {
      return JSON.parse(readFileSync(file, 'utf8')) as Profiles
    } catch {
      return { profiles: {} }
    }
  }
  const write = (profiles: Profiles) => {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(file, `${JSON.stringify(profiles, null, 2)}\n`, { mode: 0o600 })
    // The mode only applies when the file is made; keep it 0600 when it already was there
    chmodSync(file, 0o600)
  }
  /** Runs `work` holding the lock, so two processes never send the same refresh token (that revokes the sign-in). */
  const locked = async <T>(work: () => Promise<T>, sleep: (ms: number) => Promise<void>): Promise<T> => {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    for (let tries = 0; ; tries++) {
      try {
        closeSync(openSync(lock, 'wx'))
        break
      } catch {
        // A lock older than half a minute was left by a process that died
        if (existsSync(lock) && Date.now() - statSync(lock).mtimeMs > 30_000) rmSync(lock, { force: true })
        else if (tries > 100) throw new CliError(`Another process holds ${lock}; delete it if none is running`, EXIT.signIn)
        else await sleep(100)
      }
    }
    try {
      return await work()
    } finally {
      rmSync(lock, { force: true })
    }
  }
  return { file, read, write, locked }
}

export type ProfileStore = ReturnType<typeof profileStore>

type Metadata = { token_endpoint: string; authorization_endpoint?: string; registration_endpoint?: string; device_authorization_endpoint?: string; revocation_endpoint?: string }
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code'

const form = (fields: Record<string, string>) => ({ method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body: new URLSearchParams(fields).toString() })

/** What to run to sign in to `url` again, as a command: `postbox auth login https://mail.example.com`. */
const loginAgain = (app: string, url: string) => `run \`${app} auth login ${url}\` again`

export const metadataOf = async (url: string, send: typeof fetch, app: string): Promise<Metadata> => {
  const response = await send(`${url}/.well-known/oauth-authorization-server`, { headers: { accept: 'application/json' } }).catch(() => null)
  if (!response?.ok) throw new CliError(`${url} offers no OAuth sign-in (no /.well-known/oauth-authorization-server): sign in with a key instead, \`${app} auth login ${url} --with-token\` with the key on stdin`, EXIT.signIn)
  return (await response.json()) as Metadata
}

type Tokens = { access_token: string; refresh_token?: string; expires_in?: number }
const withTokens = (profile: Profile, tokens: Tokens, now: number): Profile => ({ ...profile, accessToken: tokens.access_token, refreshToken: tokens.refresh_token ?? profile.refreshToken, expiresAt: now + (tokens.expires_in ?? 3600) * 1000 })

/**
 * The device code flow: registers this CLI as a public client, asks for a code, shows it on stderr, and polls until
 * the owner approves it (or says no, or the code expires).
 */
export const deviceLogin = async ({ url, app, send, tell, sleep, signal, now }: { url: string; app: string; send: typeof fetch; tell: (text: string) => void; sleep: (ms: number) => Promise<void>; signal: AbortSignal; now: () => number }): Promise<Profile> => {
  const metadata = await metadataOf(url, send, app)
  if (!metadata.device_authorization_endpoint || !metadata.registration_endpoint) throw new CliError(`${url} has no device sign-in: sign in with a key instead (\`${app} auth login ${url} --with-token\`)`, EXIT.signIn)
  const registered = await send(metadata.registration_endpoint, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ client_name: `${app} CLI on ${hostname()}`, grant_types: [DEVICE_GRANT, 'refresh_token'] }) })
  if (!registered.ok) throw new CliError(`Could not register this CLI at ${url} (${registered.status})`, EXIT.signIn)
  const { client_id: clientId } = (await registered.json()) as { client_id: string }
  const started = await send(metadata.device_authorization_endpoint, form({ client_id: clientId, scope: 'read write' }))
  if (!started.ok) throw new CliError(`Could not start the sign-in at ${url} (${started.status})`, EXIT.signIn)
  const device = (await started.json()) as { device_code: string; user_code: string; verification_uri: string; verification_uri_complete?: string; expires_in: number; interval?: number }
  const code = device.user_code.length === 8 ? `${device.user_code.slice(0, 4)}-${device.user_code.slice(4)}` : device.user_code
  tell(`Open ${device.verification_uri_complete ?? device.verification_uri} and check that it shows ${code}, or type the code at ${device.verification_uri}.`)
  let interval = (device.interval ?? 5) * 1000
  const until = now() + device.expires_in * 1000
  while (now() < until) {
    await sleep(interval)
    if (signal.aborted) throw signal.reason instanceof CliError ? signal.reason : new CliError('Stopped.', EXIT.interrupted)
    const polled = await send(metadata.token_endpoint, form({ grant_type: DEVICE_GRANT, device_code: device.device_code, client_id: clientId }))
    const body = (await polled.json().catch(() => ({}))) as Tokens & { error?: string; error_description?: string; interval?: number }
    if (polled.ok) return withTokens({ url, clientId }, body, now())
    if (body.error === 'authorization_pending') continue
    if (body.error === 'slow_down') {
      interval = (body.interval ?? interval / 1000 + 5) * 1000
      continue
    }
    // The server's own words name its endpoints, for raw OAuth clients; a person here needs the command instead
    if (body.error === 'access_denied') throw new CliError('The owner said no.', EXIT.signIn)
    if (body.error === 'expired_token') throw new CliError(`The code expired before it was approved: ${loginAgain(app, url)}.`, EXIT.signIn)
    if (body.error === 'invalid_grant') throw new CliError(`The server no longer knows this code: ${loginAgain(app, url)}.`, EXIT.signIn)
    throw new CliError(`Sign-in failed (${body.error ?? polled.status}): ${loginAgain(app, url)}.`, EXIT.signIn)
  }
  throw new CliError(`The code expired before it was approved: ${loginAgain(app, url)}.`, EXIT.signIn)
}

/**
 * How this computer opens a page in its browser, or null when it can't: over SSH, or on Linux without a display.
 * The address goes as one argument, never through a shell.
 *
 * @example
 * const open = browserOpener(process.env)
 * if (open) await open('https://api.example.com/oauth/authorize?…') // true once the browser was started
 */
export const browserOpener = (env: Record<string, string | undefined>, platform = process.platform): ((url: string) => Promise<boolean>) | null => {
  if (env.SSH_CONNECTION || env.SSH_TTY) return null
  const command = platform === 'darwin' ? ['open'] : platform === 'win32' ? ['rundll32', 'url.dll,FileProtocolHandler'] : env.DISPLAY || env.WAYLAND_DISPLAY ? ['xdg-open'] : null
  if (!command) return null
  return (url) =>
    new Promise((done) => {
      const child = spawn(command[0]!, [...command.slice(1), url], { stdio: 'ignore', detached: true })
      child.once('error', () => done(false))
      child.once('spawn', () => (child.unref(), done(true)))
    })
}

const base64url = (bytes: Buffer) => bytes.toString('base64url')
const page = (title: string, text: string) => `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font:16px system-ui;margin:4rem auto;max-width:32rem"><h1 style="font-size:1.4rem">${title}</h1><p>${text}</p>`

/** Waits for the browser to come back to the loopback redirect with this sign-in's `state`; answers its code. */
const callbackOf = (server: Server, state: string, signal: AbortSignal) =>
  new Promise<string>((resolve, reject) => {
    const stop = () => reject(signal.reason instanceof CliError ? signal.reason : new CliError('Stopped.', EXIT.interrupted))
    if (signal.aborted) return stop()
    signal.addEventListener('abort', stop, { once: true })
    server.on('request', (request, response) => {
      const back = new URL(request.url ?? '/', 'http://127.0.0.1')
      if (back.pathname !== '/callback') return void response.writeHead(404).end()
      // Another page's request, not this sign-in's answer: refused, and the sign-in goes on waiting
      if (back.searchParams.get('state') !== state) return void response.writeHead(400, { 'content-type': 'text/html; charset=utf-8' }).end(page('Not this sign-in', 'This answer is for another sign-in. Go back to the terminal.'))
      const code = back.searchParams.get('code')
      const done = code ? page('Signed in', 'You can close this tab and go back to the terminal.') : page('Not signed in', 'The sign-in was refused. Go back to the terminal.')
      response.writeHead(code ? 200 : 403, { 'content-type': 'text/html; charset=utf-8', connection: 'close' }).end(done)
      signal.removeEventListener('abort', stop)
      if (code) resolve(code)
      else reject(new CliError(back.searchParams.get('error') === 'access_denied' ? 'The owner said no.' : `Sign-in failed (${back.searchParams.get('error') ?? 'no code'}).`, EXIT.signIn))
    })
  })

/**
 * Sign-in in the browser on this computer: registers this CLI as a public client with a loopback redirect on a free
 * port, opens the server's consent page (PKCE, S256), and exchanges the code the page sends back. Answers null when
 * the server has no such sign-in, so the caller can use the device flow instead. The address is printed too, for when
 * no browser opens.
 */
export const browserLogin = async ({ url, app, send, tell, signal, now, open }: { url: string; app: string; send: typeof fetch; tell: (text: string) => void; signal: AbortSignal; now: () => number; open: (url: string) => Promise<boolean> }): Promise<Profile | null> => {
  const metadata = await metadataOf(url, send, app)
  if (!metadata.authorization_endpoint || !metadata.registration_endpoint) return null
  const server = createServer()
  await new Promise<void>((listening, failed) => (server.once('error', failed), server.listen(0, '127.0.0.1', listening)))
  // Ten minutes, as a device code lasts
  const limit = AbortSignal.any([signal, AbortSignal.timeout(600_000)])
  try {
    const redirectUri = `http://127.0.0.1:${(server.address() as AddressInfo).port}/callback`
    const registered = await send(metadata.registration_endpoint, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ client_name: `${app} CLI on ${hostname()}`, redirect_uris: [redirectUri], grant_types: ['authorization_code', 'refresh_token'], token_endpoint_auth_method: 'none' }) })
    if (!registered.ok) return null
    const { client_id: clientId } = (await registered.json()) as { client_id: string }
    const verifier = base64url(randomBytes(32))
    const state = base64url(randomBytes(16))
    const authorize = new URL(metadata.authorization_endpoint)
    for (const [key, value] of Object.entries({ response_type: 'code', client_id: clientId, redirect_uri: redirectUri, code_challenge: base64url(createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256', state, scope: 'read write' })) authorize.searchParams.set(key, value)
    const code = callbackOf(server, state, limit)
    // Handled where it is awaited, after the browser was opened; the browser may answer first
    code.catch(() => undefined)
    tell(`Opening ${authorize} in your browser. If none opens, open that address on this computer.`)
    if (!(await open(authorize.toString()))) tell(`No browser opened: open the address above, or stop and run \`${app} auth login ${url} --device\` to approve a code from any device.`)
    const given = await code.catch((error: unknown) => {
      if (error instanceof CliError && error.exitCode === EXIT.interrupted && limit.aborted && !signal.aborted) throw new CliError(`The browser never came back in ten minutes: ${loginAgain(app, url)}.`, EXIT.signIn)
      throw error
    })
    const exchanged = await send(metadata.token_endpoint, form({ grant_type: 'authorization_code', code: given, redirect_uri: redirectUri, client_id: clientId, code_verifier: verifier }))
    const body = (await exchanged.json().catch(() => ({}))) as Tokens & { error?: string }
    if (!exchanged.ok) throw new CliError(`Sign-in failed (${body.error ?? exchanged.status}): ${loginAgain(app, url)}.`, EXIT.signIn)
    return withTokens({ url, clientId }, body, now())
  } finally {
    server.closeAllConnections()
    server.close()
  }
}

/**
 * A new access token from the profile's refresh token, under the lock. A token another process refreshed meanwhile is
 * taken as it is; `stale` is the token a server just refused, renewed even before it expires.
 */
export const refreshProfile = async ({ app, store, name, send, sleep, now, stale }: { app: string; store: ProfileStore; name: string; send: typeof fetch; sleep: (ms: number) => Promise<void>; now: () => number; stale?: string }): Promise<Profile> =>
  store.locked(async () => {
    const profiles = store.read()
    const profile = profiles.profiles[name]
    if (!profile?.refreshToken || !profile.clientId) throw new CliError(`The sign-in for ${name} can't be renewed: ${loginAgain(app, profile?.url ?? '<url>')}`, EXIT.signIn)
    const refused = stale !== undefined && profile.accessToken === stale
    if (!refused && profile.accessToken && profile.expiresAt && profile.expiresAt - 60_000 > now()) return profile
    const metadata = await metadataOf(profile.url, send, app)
    const response = await send(metadata.token_endpoint, form({ grant_type: 'refresh_token', refresh_token: profile.refreshToken, client_id: profile.clientId }))
    const body = (await response.json().catch(() => ({}))) as Tokens & { error?: string }
    if (!response.ok) throw new CliError(`The sign-in for ${name} has ended (${body.error ?? response.status}): ${loginAgain(app, profile.url)}`, EXIT.signIn)
    const renewed = withTokens(profile, body, now())
    store.write({ ...profiles, profiles: { ...profiles.profiles, [name]: renewed } })
    return renewed
  }, sleep)

/** Revokes a profile's refresh token, as far as the server lets it; signing out never fails on it. */
export const revokeProfile = async (profile: Profile, send: typeof fetch, app: string) => {
  if (!profile.refreshToken) return
  try {
    const metadata = await metadataOf(profile.url, send, app)
    if (metadata.revocation_endpoint) await send(metadata.revocation_endpoint, form({ token: profile.refreshToken, ...(profile.clientId ? { client_id: profile.clientId } : {}) }))
  } catch {
    // Offline or gone: the local sign-out still happens
  }
}
