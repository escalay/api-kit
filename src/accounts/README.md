# accounts

Users for an app of your own: people sign in with a mailed code, Apple or Google, every row they make belongs to a workspace, and the same user is behind their browser, their phone, their API keys, their command line and the AI apps they connect; Better Auth does the signing in, inside the app's own database, and the kit does the rest.

## Use it when

- Strangers sign up: a consumer or small-team app on the web, a phone or both.
- One person runs it for themselves and wants the same API (`SIGN_UP=closed` after the first account).
- Users should connect Claude, ChatGPT or a command line to their own data.

## Don't use it when

- Only you and your team sign in: `people` (passkeys, Cloudflare Access).
- You share one thing with a few guests who need no account: `sharing`.
- You need single sign-on for companies (SAML, SCIM): not here.

## Add it

```bash
npx @escalay/kit add accounts --wire
pnpm exec kit feature recipes --fields "title:string" --per-workspace
```

Needs `audit`, `oauth`, `db`, `mcp`, `pagination` and `better-auth` 1.7. For the browser or a phone:
`npx @escalay/kit add accounts-react --wire`.

## Wire it

`kit add accounts --wire` writes `src/accounts.ts` and this into `src/app.ts`:

```ts
const accounts = await createAccounts({ db, audit, name: 'Notes', origin: env.PUBLIC_ORIGIN, secret: env.ACCOUNTS_SECRET, sendMail: resendMail({ key: env.MAIL_KEY, from: env.MAIL_FROM }) })
const oauth = createOAuth({ …, publicOrigin: env.PUBLIC_ORIGIN, users: accounts.oauth })
const app = createAgentApi({ …, oauth, tags: [...tags, ...accounts.tags], auth: { …, open: ACCOUNTS_OPEN_PATHS, users: accounts.users(['/api/notes', '/api/notes/*', '/mcp']) } })
app.use('*', audit.writes(app))
accounts.register(app, { oauth })   // before the features
// MCP: tools: [...tools, ...userTools(), ...accountTools()]   scheduled: await accountsWork(app)
```

A feature's handler asks who it is for, and its queries take the answer (`kit feature --per-workspace` writes both):

```ts
const { id, workspace } = requireWorkspace(c)          // 403 for a key of the owner's; 'admin' asks for that role
await db.select().from(notes).where(and(eq(notes.workspaceId, workspace), eq(notes.id, noteId)))
```

Locally there is nothing to set up: sign-in codes are printed where the app runs.

The generated `sign-up` switch closes registration without a deploy. Turning it back on respects `SIGN_UP`.
With `SIGN_UP=invite`, `SIGN_UP_EMAILS` lists the addresses that may join without an invite, the first user's included.
`GET /sign-in/options` lists browser providers and whether the app shares workspaces.

## Options

`createAccounts(options)`:

| Option | Type | Default | What it does |
|---|---|---|---|
| `db`, `name`, `origin`, `secret` | | required | the database, the app's name in mails, its one public address, 32 random bytes |
| `sendMail` | `SendMail` | prints, on a local address only | `resendMail({ key, from, url })`: Resend, or anything with its API |
| `workspaces` | `'personal'` \| `'shared'` | `'personal'` | one each, or also ones users share by invite |
| `workspaceLabel` | string | `Workspace` | what people see it called |
| `signUp` | `'open'` \| `'invite'` \| `'closed'`, or `(email) =>` one of them | `'open'` | who may make an account |
| `google`, `apple` | | off | client ids, and a secret for the button on the sign-in page |
| `terms` | `{ version, url, privacyUrl? }` | none | nothing but the account works until the current version is accepted |
| `minimumAge`, `consents` | number, record | none | said at sign-in; optional choices, no until a yes |
| `personalData` | `PersonalData[]` or a function | none | each table with something of a user's: what a copy holds and deleting empties |
| `files` | `FileStore` | the database | where copies of data wait (the object-store part fits) |
| `onDelete` | `(user) => Promise` | none | another service's records; a throw stops the deletion |
| `audit` | `Audit` | none | records sign-ins, connected apps and every change |
| `hourlyLimit` | number \| false | 20 | suspensions and deletions an hour by keys and agents before the rest wait for the owner |
| `sessionDays`, `keyPrefix`, `home` | | 30, `uk`, `/` | a session's life unused, a key's start, where sign-in lands |
| `trustedOrigins`, `address`, `guards`, `brand` | | the app's own | a dev server's origin; where the caller's address is read; counters; the pages' look |

## Exports

| File | What |
|---|---|
| `index.ts` | `createAccounts` → `users(paths)`, `oauth`, `tags`, `register`, `work`, `userOf`, `removeUser`; `accountsWork(app)`, `ACCOUNTS_OPEN_PATHS` |
| `identity.ts` | `requireWorkspace(c, role?)`, `requireSession(c)` (in person: no key, no connected app), `factsOf`, `WORKSPACE_HEADER` |
| `mail.ts` | `resendMail`, `printMail` |
| `tools.ts` | `userTools` (the owner's: `admin` toolset), `accountTools` (`whoami`, for a connected app) |
| `routes.ts` | `ACCOUNT_TAG`, `WORKSPACES_TAG`, `USERS_TAG` |
| `repo.ts` | `personalWorkspaceOf`: `usr_1` → `wsp_1` |
| `schema.ts` | `ACCOUNTS_MIGRATIONS` and the tables: `users`, `userSessions`, `userLogins`, `userCodes`, `userRateLimits`, `workspaces`, `workspaceMembers`, `workspaceInvites`, `userApps`, `userKeys`, `userConsents`, `userExports`, `userExportParts`, `userRequests` |
| `testing.ts` | tests only: `signedInUser`, `callersOf`, `acceptTerms`, `accountsExamples`, `featureGaps` |

Routes: `/api/account` (profile, `/sessions`, `/apps`, `/keys`, `/consents`, `/exports`, `/deletion`), `/api/workspaces`
(shared only), and for whoever runs the app `/api/users`, `/api/user-stats`, `/api/user-requests`. Pages: `/sign-in`, `/join`.

## Flows

Signing in with a code, from a browser or a phone:

```mermaid
sequenceDiagram
  participant P as Person
  participant A as App
  participant M as Mail
  P->>A: POST /auth/email-otp/send-verification-otp
  A->>M: six digits, ten minutes, kept hashed
  P->>A: POST /auth/sign-in/email-otp
  A-->>P: a cookie (browser) or set-auth-token (phone)
  P->>A: GET /api/account
```

Connecting an AI app or a command line, on the app's own OAuth server:

```mermaid
sequenceDiagram
  participant C as AI app
  participant A as App
  participant P as Person
  C->>A: GET /mcp, answered 401 with where to sign in
  C->>P: opens /oauth/authorize
  P->>A: signs in, picks a workspace and explicitly allows changes if needed
  A-->>C: tokens for this user in that workspace
  C->>A: tools, as the user
```

Deleting an account:

```mermaid
stateDiagram-v2
  [*] --> Asked: DELETE /api/account
  Asked --> Blocked: owns any shared workspace
  Blocked --> Asked: handed over or deleted
  Asked --> Gone: sessions, apps, rows, files, then the user
```

## Rules

- A user is a caller kind of its own: never an owner, team member or key, never `admin`, and only on the paths given to `accounts.users`. Every other route answers them 403.
- Every query of a user's rows names the workspace from `requireWorkspace`, never one from the request.
- A new table with something of a user's in it goes into `personalData` the day it is made: copies and deletion both read that list.
- No passwords. A code is stored hashed, works once for ten minutes and five tries; limits are counted in the database, so they hold across Workers.
- A browser's session is an HttpOnly cookie, and no answer to a browser carries the token.
- An agent can suspend or delete up to 20 users per hour by default. The owner decides the rest in person.
- A failed approval can be retried. Maintenance resumes interrupted deletions and clears the audit history of identifiers before removing the user.
- A successful session sign-out records `user.signed_out`. Revoking a connected client records `app.revoked` for each ended grant, without the token.
- `userTools` never go to `mountA2A`. Names and emails in them were typed by strangers.

Standard: `docs/STANDARD.md` §27.

## Failure modes

| The caller sees | Why |
|---|---|
| 403 `reason: user_only` | a key, the team or their agent called a route for users |
| 403 `reason: terms` | the terms changed: show them, then `PUT /api/account/consents/terms` |
| 403 `reason: in_person` | a key or connected app tried what only the signed-in person may do |
| 403 `reason: not_a_member` | the `Kit-Workspace` header names a workspace they left |
| 403 `ACCOUNT_SUSPENDED`, `SIGN_UP_CLOSED` at sign-in | suspended, or sign-up is not open to them |
| 409 deleting an account | transfer or explicitly delete every shared workspace first, even as its only member |
| 202 suspending or deleting a user | past the hourly limit: `GET /api/user-requests`, for the owner |
| the app does not start | no `sendMail` on a public address, a short secret, or an `http` origin |

## Limits

Node (SQLite, PostgreSQL), Docker and Workers (D1, Hyperdrive), the same code. A signed-in request reads the session and the
membership: two small queries. Copies of data are zipped in memory, up to 64 MB in the database, more with `files`.
Run `accountsWork(app)` every five minutes. It builds queued exports outside the request, resumes interrupted deletions and retries failed mail without rebuilding the ZIP. A crash after sending can deliver the same link twice. Changing `secret` signs everyone out. D1's region is chosen when the database is made: `wrangler d1 create --jurisdiction eu`.

## Tests

`featureGaps` compares workspace migrations with the privacy list and checks each tool against the product playbooks. The generated tests also verify the created item in the audit log and read it from a second account.

`test/accounts-contract.ts` runs on SQLite, PostgreSQL and D1 (`test/accounts.test.ts`, `test/accounts-postgres.test.ts`,
`test/workers/accounts.test.ts`). In an app, `test/signed-in.ts`: `const { app, signIn } = await usersApp()`, then
`app.request('/api/recipes', { headers: (await signIn('sam@example.com')).headers })`.

## Upgrading

[docs/upgrading.md#accounts](https://github.com/escalay/api-kit/blob/main/docs/upgrading.md#accounts)
