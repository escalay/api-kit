import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { z } from '@hono/zod-openapi'
import { getCookie, setCookie } from 'hono/cookie'
import type { Context } from 'hono'
import brand from '../brand/brand.js'
import {
  boardTools,
  boardsRepo,
  countRange,
  createAgentApi,
  createBrand,
  createOAuth,
  databaseProvider,
  dbGuardStore,
  dbOAuthStore,
  defineFeatures,
  featureTools,
  frontDoorOpen,
  generateOAuthKey,
  isAdmin,
  KEYS_TAG,
  PEOPLE_OPEN_PATHS,
  PEOPLE_TAG,
  registerBoards,
  registerKeys,
  registerPeople,
  registerSetup,
  serveAiCatalog,
  serveFrontDoor,
  serveGuide,
  sessionOf,
  SETUP_OPEN_PATHS,
  SETUP_TAG,
  storedKeysOf,
  switches,
  switchTools,
  SWITCHES_TAG,
  telemetry,
  telemetryTools,
  TELEMETRY_TAG,
  type Db,
} from './kit/index.js'
import { mountA2A } from './kit/a2a/index.js'
import { ACCOUNTS_OPEN_PATHS, accountTools, createAccounts, userTools, type SendMail } from './kit/accounts/index.js'
import { AUDIT_TAG, auditTools, createAudit, registerAudit } from './kit/audit/index.js'
import { guideSkills, inProcess, mcpServerFactory, mcpTool, mountMcp } from './kit/mcp/index.js'
import { createSharing, registerSharing, SHARING_OPEN_PATHS, SHARING_TAG } from './kit/sharing/index.js'
import { registerActivity } from './activity.js'
import { Print, printExample, printOf, registerPrints, registerSearch, searchTools } from './prints.js'

const info = { name: brand.name, title: brand.title, description: brand.description, version: '1.0.0' }
const web = { dir: resolve('dist') }
const icon = readFileSync('brand/icon.svg', 'utf8')
const guide = {
  'llms.txt':
    '# Forma\n\nFind prints by title, color or motif. Save a print to a board with its print:<id> reference. The demo uses local color matching and a local webhook receiver.\n\n{{api.endpoints}}\n\n{{mcp.tools}}',
  'skills/forma/SKILL.md':
    '---\nname: forma\ndescription: Find and collect prints by color, shape or title.\n---\n\nUse `search_prints` for a color such as orange. Choose a result, then use `list_boards` and `save_to_board` with its print:<id> reference.',
}
const features = defineFeatures({
  search: { title: 'Print search', description: 'Find prints by color, shape, words or a picture.' },
  webhooks: { title: 'Local webhook', description: 'Deliver signed proof events to the built-in receiver.' },
  'usage-report': { title: 'Local usage report', description: 'Send anonymous counts to the built-in collector.' },
})
const tools = [
  ...featureTools(searchTools, features, 'search'),
  ...boardTools({ noun: 'prints', label: (item) => item.title, refExample: 'print:orbit' }),
  ...switchTools({ example: 'search', toolset: 'admin' }),
  ...telemetryTools({ toolset: 'admin' }),
]
const shared = mcpTool({
  name: 'view_collection',
  title: 'View collection',
  description: 'Read the prints shared at this board address.',
  input: z.object({}),
  call: (_, at) => ({ path: '/api/boards/' + encodeURIComponent(at!.params.space!) }),
  summarize: (board: { name: string; items: number }) => board.name + ' (' + board.items + ' prints)',
  annotations: { readOnlyHint: true, openWorldHint: false },
})

type Options = { db: Db; publicOrigin: string; keys?: Map<string, string>; setupCode?: string; demo?: boolean; sendMail?: SendMail }

/** Wires the same print catalog for the browser, REST, MCP and A2A. @example await createApp({db, publicOrigin:'http://localhost:4400'}) */
export const createApp = async ({ db, publicOrigin, keys = new Map(), setupCode, demo = false, sendMail }: Options) => {
  const local = new URL(publicOrigin)
  if (demo && !['localhost', '127.0.0.1'].includes(local.hostname))
    throw new Error('The preview needs a loopback origin.')
  const guards = await dbGuardStore(db)
  const store = await dbOAuthStore(db)
  const flags = switches({ catalog: features, providers: [databaseProvider(db)] })
  const fixedKeys = [...keys.values()]
  const admin = (c: Context) => isAdmin(c.get('caller'), fixedKeys)
  const people = sessionOf(db)
  const nonce = randomBytes(32).toString('base64url')
  const previewCookie = 'forma-' + local.port
  const session = async (c: Context) =>
    (await people(c)) ??
    (demo && getCookie(c, previewCookie) === nonce ? { email: 'owner@example.test', role: 'owner' as const } : null)
  const owner = async (c: Context) => {
    const current = await session(c)
    return current?.role === 'owner' ? current.email : null
  }
  const repo = boardsRepo(db)
  const space = async (id: string) => {
    const board = await repo.get(id)
    return board ? { id: board.id, name: board.id, title: board.name } : null
  }
  const sharing = await createSharing({
    db,
    secret: randomBytes(32).toString('hex'),
    spaces: { byId: space, byName: space },
    owner,
    fixedKeys,
    spaceOfPath: (path) => /^\/api\/boards\/([a-z0-9-]+)(?:\/items\/[^/]+)?$/.exec(path)?.[1] ?? null,
  })
  const audit = await createAudit(db)
  // Visitors with an account of their own; without `sendMail` the sign-in code is printed where the app runs
  const accounts = await createAccounts({ db, audit, name: brand.title, origin: publicOrigin, secret: randomBytes(32).toString('hex'), sendMail, home: '/app/' })
  const oauth = createOAuth({
    name: brand.title,
    signingKey: await generateOAuthKey(),
    store,
    owner,
    publicOrigin,
    limits: { store: guards },
    ...sharing.oauth,
    users: accounts.oauth,
  })
  const app = createAgentApi({
    ...info,
    home: false,
    address: 'socket',
    oauth,
    brand: createBrand(brand, { svg: icon, inputsHash: 'local' }),
    tags: [
      { name: 'Prints', description: 'Browse and find prints.' },
      { name: 'Boards', description: 'Collect prints.' },
      { name: 'Activity', description: 'Proof log and deliveries.' },
      PEOPLE_TAG,
      SETUP_TAG,
      KEYS_TAG,
      SHARING_TAG,
      SWITCHES_TAG,
      TELEMETRY_TAG,
      AUDIT_TAG,
      ...accounts.tags,
    ],
    auth: {
      realm: brand.name,
      keys,
      storedKeys: storedKeysOf(db),
      session,
      relay: ['/mcp', '/a2a', sharing.relay],
      users: accounts.users(['/api/v1/prints', '/api/v1/prints/*', '/api/v1/search', '/mcp']),
      open: [
        ...frontDoorOpen(web),
        '/app',
        '/app/*',
        ...PEOPLE_OPEN_PATHS,
        ...SETUP_OPEN_PATHS,
        ...SHARING_OPEN_PATHS,
        ...ACCOUNTS_OPEN_PATHS,
        ...(demo ? ['/local/session'] : []),
      ],
    },
    guards: { store: guards, skip: [...sharing.neverKept, '/local/session'] },
  })
  // Only a page on this preview origin can start the local demo session.
  if (demo)
    app.post('/local/session', (c) => {
      const url = new URL(c.req.url)
      if (
        !['localhost', '127.0.0.1'].includes(url.hostname) ||
        url.port !== local.port ||
        c.req.header('origin') !== url.origin ||
        c.req.header('x-forma') !== 'preview'
      )
        return c.body(null, 403)
      setCookie(c, previewCookie, nonce, { path: '/', httpOnly: true, sameSite: 'Strict' })
      return c.body(null, 204)
    })
  app.use('*', audit.writes(app))
  accounts.register(app, { oauth })
  registerAudit(app, { audit })
  await registerPeople(app, { db, rpName: brand.title, fixedKeys })
  await registerSetup(app, { db, code: setupCode, guards, fixedKeys, steps: [] })
  await registerKeys(app, { db, fixedKeys })
  await registerBoards(app, {
    db,
    pageSize: 20,
    item: Print,
    itemOf: printOf,
    refExample: 'print:orbit',
    itemExample: printExample.card,
  })
  if (!(await repo.list()).length) await repo.create({ name: 'Studio picks', description: null })
  await registerSharing(app, sharing, { oauth })
  await flags.register(app, { isOwner: admin })
  registerPrints(app)
  registerSearch(flags.gated(app, 'search'), guards)
  const activity = await registerActivity(app, db, () => flags.isOn('webhooks', {}, { fresh: true }))
  const usage = telemetry({
    product: brand.name,
    schemaVersion: 1,
    version: info.version,
    url: 'https://collector.example.test',
    collect: async () => ({ boards: countRange((await repo.list()).length) }),
    fetch: async () => Response.json({}),
    switch: { isOn: () => flags.isOn('usage-report'), set: (on, by) => flags.set({ key: 'usage-report', on, by }) },
  })
  await usage.register(app, { db, isOwner: admin })
  serveGuide(app, { files: guide, vars: () => ({}), full: ['llms.txt', 'skills/*'] })
  const { skills, prompts } = await guideSkills({ files: guide })
  const callApi = inProcess(app)
  const allowedHostnames = ['localhost', '127.0.0.1']
  mountMcp(app, {
    factory: mcpServerFactory({
      info,
      skills,
      prompts,
      instructions: brand.description,
      tools: [...tools, ...userTools(), ...auditTools(), ...accountTools()],
      callApi,
      tasks: { store },
    }),
    allowedHostnames,
  })
  mountMcp(app, {
    path: sharing.mcpPath,
    factory: mcpServerFactory({ info, instructions: 'Read this board.', tools: [shared], callApi, tasks: { store } }),
    allowedHostnames,
  })
  mountA2A(app, {
    info,
    callApi,
    oauth: true,
    store,
    skills: [{ tool: searchTools[0]!, text: 'q', tags: ['prints'], examples: ['orange'] }],
  })
  serveAiCatalog(app, { host: brand.title, apiTitle: brand.title, queries: { api: ['Find orange prints'] } })
  if (!serveFrontDoor(app, web)) throw new Error('No browser build. Run pnpm build first.')
  const sweep = async () => {
    await sharing.sweep()
    await accounts.work()
    await activity.sweep()
    await activity.prune()
    await usage.sendDaily(db)
  }
  return { app, tools, sweep }
}
