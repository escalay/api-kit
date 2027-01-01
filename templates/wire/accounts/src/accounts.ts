/**
 * The app's users: how they sign in, and which features are theirs (`kit add accounts --wire`). On once ACCOUNTS_SECRET and
 * PUBLIC_ORIGIN are set; connected AI apps and command lines also need OAUTH_SIGNING_KEY.
 */
import { flagsOf } from './features/flags.js'
import type { Env } from './app.js'
import { FEATURES, type Feature } from './features/index.js'
import { createAccounts, resendMail, type PersonalData } from './kit/accounts/index.js'
import type { Audit } from './kit/audit/index.js'
import type { Db } from './kit/index.js'

/** A feature whose rows belong to a workspace (`kit feature <name> --per-workspace`): signed-in users call its routes. */
export type WorkspaceFeature = Feature & {
  /** The paths users may call; everything else answers them 403. */
  userPaths: string[]
  /** Its tables, for a copy of someone's data and for deleting it. */
  personalData: PersonalData[]
}
const workspaceFeatures = () => FEATURES.filter((feature): feature is WorkspaceFeature => 'userPaths' in feature)

export const userPaths = () => [...workspaceFeatures().flatMap((feature) => feature.userPaths), '/mcp']

export const openAccounts = async ({ db, env, audit }: { db: Db; env: Env; audit: Audit }) => {
  if (!env.ACCOUNTS_SECRET || !env.PUBLIC_ORIGIN) return undefined
  const flags = flagsOf(db, env)
  return createAccounts({
    db,
    audit,
    name: '__title__',
    origin: env.PUBLIC_ORIGIN,
    secret: env.ACCOUNTS_SECRET,
    // 'shared' lets users make workspaces and invite people; 'personal' is one user, one workspace
    workspaces: 'personal',
    signUp: async (email) => {
      if (env.SIGN_UP === 'closed' || !(await flags.isOn('sign-up', {}, { fresh: true }))) return 'closed'
      if (env.SIGN_UP !== 'invite') return 'open'
      const listed = (env.SIGN_UP_EMAILS ?? '').toLowerCase().split(',').map((one) => one.trim())
      return listed.includes(email) ? 'open' : 'invite'
    },
    // Without a key the codes are printed here, which only a local address allows
    sendMail:
      env.MAIL_KEY && env.MAIL_FROM
        ? resendMail({ key: env.MAIL_KEY, from: env.MAIL_FROM, url: env.MAIL_URL || undefined })
        : undefined,
    google: env.GOOGLE_CLIENT_ID
      ? {
          clientIds: env.GOOGLE_CLIENT_ID.split(',').map((id) => id.trim()),
          clientSecret: env.GOOGLE_CLIENT_SECRET || undefined,
        }
      : undefined,
    apple:
      env.APPLE_CLIENT_ID || env.APPLE_BUNDLE_ID
        ? {
            clientId: env.APPLE_CLIENT_ID || undefined,
            clientSecret: env.APPLE_CLIENT_SECRET || undefined,
            bundleId: env.APPLE_BUNDLE_ID || undefined,
          }
        : undefined,
    personalData: () => workspaceFeatures().flatMap((feature) => feature.personalData),
  })
}
