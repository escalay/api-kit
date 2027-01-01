/**
 * Better Auth, set up the kit's way over the app's own database: a code by email, Apple and Google, no passwords. Only
 * the endpoints an app needs are let through (`AUTH_PATHS`); the rest of its API (sessions with their tokens, deleting,
 * changing an email) has the kit's own routes, which record what they do.
 */
import { drizzleAdapter } from 'better-auth/adapters/drizzle'
import { APIError } from 'better-auth/api'
import { betterAuth } from 'better-auth'
import { bearer, emailOTP } from 'better-auth/plugins'
import { newId } from '../core/ids.js'
import type { Db } from '../db/index.js'
import type { AccountsRepo } from './repo.js'
import { userCodes, userLogins, userRateLimits, users, userSessions } from './schema.js'

export type SignUp = 'open' | 'invite' | 'closed'
/** Google: the client ids whose tokens count (web, iOS, Android); `clientSecret` adds the button to the sign-in page. */
export type GoogleLogin = { clientIds: string[]; clientSecret?: string }
/** Apple: `bundleId` checks a phone's token; `clientId` (a Services ID) with `clientSecret` adds the button to the sign-in page. */
export type AppleLogin = { bundleId?: string; clientId?: string; clientSecret?: string }

export const AUTH_BASE = '/auth'
/** Better Auth's endpoints the app answers; anything else under `/auth` is a 404. */
const AUTH_PATHS = [/^\/email-otp\/send-verification-otp$/, /^\/sign-in\/(email-otp|social)$/, /^\/callback\/(apple|google)$/, /^\/get-session$/, /^\/sign-out$/]
export const isAuthPath = (path: string) => AUTH_PATHS.some((pattern) => pattern.test(path.slice(AUTH_BASE.length)))

export type SignInConfig = {
  db: Db
  repo: AccountsRepo
  name: string
  origin: string
  secret: string
  sessionDays: number
  trustedOrigins?: string[]
  google?: GoogleLogin
  apple?: AppleLogin
  signUp: (email: string) => SignUp | Promise<SignUp>
  sendCode: (email: string, code: string) => Promise<void>
  onSignedUp: (user: { id: string; name: string; email: string }) => Promise<void>
  onSignedIn: (userId: string) => Promise<void>
}

const DAY = 86_400

export const createSignIn = ({ db, repo, name, origin, secret, sessionDays, trustedOrigins = [], google, apple, signUp, sendCode, onSignedUp, onSignedIn }: SignInConfig) => {
  const mayJoin = async (email: string) => {
    const now = await signUp(email.trim().toLowerCase())
    return now === 'open' || (now === 'invite' && (await repo.invited(email)))
  }
  return betterAuth({
    appName: name,
    baseURL: origin,
    basePath: AUTH_BASE,
    secret,
    telemetry: { enabled: false },
    trustedOrigins: [origin, ...trustedOrigins, ...(apple?.clientId ? ['https://appleid.apple.com'] : [])],
    database: drizzleAdapter(db as never, { provider: 'sqlite', transaction: false, schema: { user: users, session: userSessions, account: userLogins, verification: userCodes, rateLimit: userRateLimits } }),
    user: { additionalFields: { suspendedAt: { type: 'date', required: false, input: false }, termsVersion: { type: 'string', required: false, input: false } } },
    session: { expiresIn: sessionDays * DAY, updateAge: DAY, cookieCache: { enabled: false } },
    account: { accountLinking: { enabled: true, trustedProviders: ['google', 'apple'] }, encryptOAuthTokens: true },
    socialProviders: {
      ...(google ? { google: { clientId: google.clientIds, clientSecret: google.clientSecret ?? '' } } : {}),
      ...(apple ? { apple: { clientId: apple.clientId ?? apple.bundleId ?? '', clientSecret: apple.clientSecret ?? '', ...(apple.bundleId ? { appBundleIdentifier: apple.bundleId } : {}) } } : {}),
    },
    databaseHooks: {
      user: { create: {
        before: async (user) => {
          if (await mayJoin(user.email)) return
          throw new APIError('FORBIDDEN', { code: 'SIGN_UP_CLOSED', message: 'New accounts are closed. If you were invited, sign in with the address the invite went to.' })
        },
        after: async (user) => onSignedUp(user),
      } },
      session: { create: {
        before: async (session) => {
          const user = await repo.user(session.userId)
          if (user?.suspendedAt) throw new APIError('FORBIDDEN', { code: 'ACCOUNT_SUSPENDED', message: 'This account is suspended. Contact the people who run the app.' })
          // The address is used for the limits below and never kept
          return { data: { ...session, ipAddress: null } }
        },
        after: async (session) => onSignedIn(session.userId),
      } },
    },
    // Shared by every instance; Better Auth counts in memory by default, which on Workers is no limit at all
    rateLimit: { enabled: true, storage: 'database', window: 60, max: 100, customRules: { '/email-otp/send-verification-otp': { window: 60, max: 3 }, '/sign-in/email-otp': { window: 60, max: 10 }, '/sign-in/social': { window: 60, max: 10 }, '/get-session': false } },
    advanced: {
      cookiePrefix: 'account',
      // Set by the kit from the address it trusts (`auth` in index.ts), whatever the caller sent
      ipAddress: { ipAddressHeaders: ['x-kit-address'] },
      database: { generateId: ({ model }) => newId(({ user: 'usr', session: 'ses', account: 'log', verification: 'cod', rateLimit: 'lim' } as Record<string, string>)[model] ?? 'acc') },
    },
    plugins: [
      bearer({ requireSignature: true }),
      emailOTP({
        otpLength: 6, expiresIn: 600, allowedAttempts: 5, storeOTP: 'hashed',
        sendVerificationOTP: async ({ email, otp, type }) => {
          if (type !== 'sign-in') return
          // Someone who could not join is sent nothing, and told nothing: the answer is the same for every address
          if (!(await repo.userByEmail(email)) && !(await mayJoin(email))) return
          await sendCode(email, otp)
        },
      }),
    ],
  })
}

export type SignIn = ReturnType<typeof createSignIn>
