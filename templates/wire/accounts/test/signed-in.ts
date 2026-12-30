/**
 * The app with its users on, for tests. `usersApp` signs in whom a test needs; `createApp` and `examplesRun` stand in for
 * the app's and the kit's in the checks that call every route, each route as whoever it is for: a user, or the key.
 */
import { createApp as plainApp } from '../src/app.js'
import { userPaths } from '../src/accounts.js'
import { acceptTerms, accountsExamples, callersOf, signedInUser } from '../src/kit/accounts/testing.js'
import { hashApiKey, testDb } from '../src/kit/index.js'
import { examplesRun as plainRun } from '../src/kit/testing/index.js'

const ACCOUNTS_SECRET = 'an accounts secret of thirty-two bytes or more, for tests only'
type Options = Parameters<typeof plainApp>[0]

const withUsers = async ({ db, env, ...rest }: Options) => {
  const app = await plainApp({ db, env: { ...env, ACCOUNTS_SECRET, PUBLIC_ORIGIN: 'https://api.test' }, ...rest })
  const signIn = async (email: string) => {
    const user = await signedInUser(db, { secret: ACCOUNTS_SECRET, email })
    await acceptTerms(app, user)
    return { ...user, headers: { ...user.headers, 'content-type': 'application/json' } }
  }
  return { app, signIn }
}

/** An app of its own database; `signIn('sam@example.com')` answers a user with the `headers` to call it as them. */
export const usersApp = async (key = 'test-key') => withUsers({ db: await testDb(), env: { API_KEYS: `tester:${hashApiKey(key)}` } })

const examplesOf = new WeakMap<object, () => ReturnType<typeof accountsExamples>>()

export const createApp = async (options: Options) => {
  const { app, signIn } = await withUsers(options)
  const user = await signIn('sam@example.com')
  const called = callersOf(app, user, userPaths())
  examplesOf.set(called, () => accountsExamples(app, options.db, { secret: ACCOUNTS_SECRET, user }))
  return called
}

export const examplesRun: typeof plainRun = async (app, doc, options = {}) => {
  const more = await examplesOf.get(app)?.()
  return plainRun(app, doc, { ...options, bodies: { ...options.bodies, ...more?.bodies }, paramsFor: { ...options.paramsFor, ...more?.paramsFor }, expect: { ...options.expect, ...more?.expect } })
}
