/** The two kinds of device the accounts client runs on, each talking to an app in this process. */
import { createAccountsClient } from '../src/browser/accounts-client.js'
import { ORIGIN, type NotesApp } from './accounts-fixture.js'

/** A browser: keeps cookies, says where a request comes from, and shows no script the cookie. */
export const browserFetch = (at: NotesApp) => {
  const jar = new Map<string, string>()
  return (async (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers)
    if (jar.size) headers.set('cookie', [...jar].map(([name, value]) => `${name}=${value}`).join('; '))
    headers.set('sec-fetch-site', 'same-origin'); headers.set('origin', ORIGIN)
    const answer = await at.app.request(ORIGIN + path, { ...init, headers })
    for (const line of answer.headers.getSetCookie()) { const [, name, value] = /^([^=]+)=([^;]*)/.exec(line)!; if (/max-age=0/i.test(line)) jar.delete(name!); else jar.set(name!, value!) }
    return answer
  }) as typeof fetch
}

/** A phone: keeps its token in storage; `start` is the app being opened. */
export const phone = (at: NotesApp) => {
  const kept = new Map<string, string>()
  const storage = { getItemAsync: async (key: string) => kept.get(key) ?? null, setItemAsync: async (key: string, value: string) => { kept.set(key, value) }, deleteItemAsync: async (key: string) => { kept.delete(key) } }
  const start = () => createAccountsClient({ url: ORIGIN, storage, fetchImpl: ((url: string, init: RequestInit) => at.app.request(url, init)) as typeof fetch })
  return { kept, start }
}
