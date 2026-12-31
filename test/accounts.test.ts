import { describe, expect, it } from 'vitest'
import { createRoute, z } from '@hono/zod-openapi'
import { accountTools, createAccounts, resendMail, userTools } from '../src/accounts/index.js'
import { acceptTerms, accountsExamples, callersOf, featureGaps, signedInUser } from '../src/accounts/testing.js'
import { actionOf, auditTools } from '../src/audit/index.js'
import { openDb } from '../src/index.js'
import { cliGaps, examplesCheck, examplesRun, lintOpenApi, toolRoutes, toolsRun } from '../src/testing/index.js'
import { accountsContract } from './accounts-contract.js'
import { notesApp, ORIGIN, SECRET } from './accounts-fixture.js'

accountsContract('node:sqlite', () => openDb(':memory:'))

describe('the accounts and audit routes', () => {
  it('names missing privacy declarations and undocumented workspace tools', () => {
    const feature = { name: 'notes', migrations: ['create table if not exists note_images (workspace_id text)'], tools: [{ name: 'archive_note' }], userPaths: ['/api/notes'] }
    expect(featureGaps([feature], new Map())).toEqual(['notes: note_images has no personalData entry', 'notes: archive_note has no playbook'])
  })
  it('records a created child and keeps the operator email out of audit entries', async () => {
    const at = await notesApp(await openDb(':memory:'))
    at.app.openapi(createRoute({
      method: 'post', path: '/api/recipes/{recipe}/steps', operationId: 'createStep',
      request: { params: z.object({ recipe: z.string() }) }, responses: { 201: { description: 'Created' } },
    }), (c) => c.json({ id: 'step_new' }, 201, { location: '/api/steps/step_new' }))
    expect((await at.call('POST', '/api/recipes/recipe_parent/steps', at.owner)).status).toBe(201)
    const rows = await at.logged('&action=step.created')
    expect(rows[0]?.subject.id).toBe('step_new')
    expect(rows[0]?.actor.id).not.toContain('@')
    expect(await at.logged('&app=Other')).toEqual([])
  })
  it('are documented to the standard, with examples that fit, and every tool lands on one', async () => {
    const { app } = await notesApp(await openDb(':memory:'))
    const doc = await (await app.request(`${ORIGIN}/openapi.json`)).json()
    const ours = (path: string) => /account|workspaces|user|audit/.test(path)
    doc.paths = Object.fromEntries(Object.entries(doc.paths).filter(([path]) => ours(path)))
    expect(lintOpenApi(doc)).toEqual([])
    expect(examplesCheck(doc)).toEqual([])
    const tools = [...accountTools(), ...userTools(), ...auditTools()]
    expect(toolRoutes(tools, doc)).toEqual([])
    expect(cliGaps({ tools })).toEqual([])
  })

  it('answer every tool with a summary that reads', async () => {
    const db = await openDb(':memory:')
    const { app, admin } = await notesApp(db)
    const user = await signedInUser(db, { secret: SECRET })
    const { id } = await signedInUser(db, { secret: SECRET, email: 'mia@example.com' })
    const tools = [...userTools(), ...auditTools(), ...accountTools()].sort((a, b) => Number(a.name === 'delete_user') - Number(b.name === 'delete_user'))
    const samples = { list_users: { q: 'mia' }, get_user: { id }, set_user_status: { id, suspended: true, reason: 'A test' }, sign_out_user: { id }, delete_user: { id }, export_user: { id }, user_stats: {}, list_user_requests: {}, list_audit: {}, whoami: {} }
    expect(await toolsRun(tools, callersOf(app, user), samples, { headers: admin })).toEqual([])
  })

  it('work as the docs show them: every example, sent as it is, answers as documented', async () => {
    const db = await openDb(':memory:')
    const { app, admin } = await notesApp(db, { terms: { version: '2027-01', url: '/terms' } })
    const user = await signedInUser(db, { secret: SECRET })
    await acceptTerms(app, user)
    const doc = await (await app.request(`${ORIGIN}/openapi.json`)).json()
    doc.paths = Object.fromEntries(Object.entries(doc.paths).filter(([path]) => /account|workspaces|user|audit/.test(path)))
    expect(await examplesRun(callersOf(app, user), doc, { headers: admin, ...(await accountsExamples(app, db, { secret: SECRET, user })) })).toEqual([])
  })
})

describe('starting accounts', () => {
  const start = async (options: object) => createAccounts({ db: await openDb(':memory:'), name: 'Notes', origin: 'https://notes.example', secret: 'x'.repeat(32), sendMail: async () => {}, ...options })
  it('refuses what would be unsafe on a public address', async () => {
    await expect(start({ secret: 'short' })).rejects.toThrow('32 characters')
    await expect(start({ sendMail: undefined })).rejects.toThrow('sendMail')
    await expect(start({ origin: 'http://notes.example' })).rejects.toThrow('not https')
    await expect(start({ origin: 'http://localhost:4400', sendMail: undefined })).resolves.toBeTruthy()
  })
})

describe('resendMail', () => {
  it('posts Resend’s shape, to Resend or a service that speaks it, and says only the status when refused', async () => {
    const sent: { url: string; body: unknown }[] = []
    const fetchImpl = (async (url: string, init: RequestInit) => { sent.push({ url, body: JSON.parse(init.body as string) }); return new Response('sam@example.com is blocked', { status: sent.length > 1 ? 422 : 200 }) }) as typeof fetch
    const send = resendMail({ key: 'k', from: 'Notes <hi@notes.example>', url: 'https://mail.example/compat/resend/', fetchImpl })
    const mail = { to: 'sam@example.com', subject: 's', text: 't', html: 'h' }
    await send(mail)
    expect(sent).toEqual([{ url: 'https://mail.example/compat/resend/emails', body: { from: 'Notes <hi@notes.example>', ...mail, to: ['sam@example.com'] } }])
    await expect(send(mail)).rejects.toThrow(/^The mail service answered 422$/)
  })
})

describe('what a change is called', () => {
  it.each([['deleteNote', 'note.deleted'], ['archiveOldNote', 'old_note.archived'], ['copyNote', 'note.copied'], ['sendInvite', 'invite.sent'], ['publish', 'publish']])('%s → %s', (id, action) => expect(actionOf(id)).toBe(action))
})
