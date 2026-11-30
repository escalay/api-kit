import { describe, expect, it } from 'vitest'
import { createApp, TOOLS } from '../src/app.js'
import { FEATURES } from '../src/features/index.js'
import { hashApiKey, testDb } from '../src/kit/index.js'
import { examplesCheck, examplesRun, paramsOfTools } from '../src/kit/testing/index.js'

const KEY = 'test-key'
const headers = { authorization: `Bearer ${KEY}` }

// Every operation in /openapi.json, sent as /docs shows it (its example, its parameters), answers 2xx with an answer that
// fits its schema; a docs client never has to make an example up. A new route: write its request and answer examples
describe('the OpenAPI examples', () => {
  it('give every request body and every answer an example that fits its schema', async () => {
    const app = await createApp({ db: await testDb(), env: { API_KEYS: `tester:${hashApiKey(KEY)}` } })
    expect(examplesCheck(await (await app.request('/openapi.json', { headers })).json())).toEqual([])
  })

  it('work as they are: every operation answers 2xx with an answer that fits its schema', async () => {
    const app = await createApp({ db: await testDb(), env: { API_KEYS: `tester:${hashApiKey(KEY)}` } })
    const request = async (path: string, init: RequestInit = {}) => app.request(path, { ...init, headers: { ...headers, 'content-type': 'application/json', ...(init.headers as Record<string, string>) } })
    // The ids the path parameters need: what each feature's samples make for its tools
    const samples = Object.assign({}, ...(await Promise.all(FEATURES.map((feature) => feature.samples(request)))))
    const doc = await (await app.request('/openapi.json', { headers })).json()
    // What a feature says can't work from an example with a key (a passkey ceremony), with the status it gives instead
    const expected = Object.assign({}, ...FEATURES.map((feature) => feature.examples?.expect ?? {}))
    expect(await examplesRun(app, doc, { headers, paramsFor: paramsOfTools(TOOLS, samples, doc), expect: expected })).toEqual([])
  })
})
