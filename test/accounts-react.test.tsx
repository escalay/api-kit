// @vitest-environment happy-dom
/** The accounts hooks against the real routes, signed in as a phone; `accounts-client.test.ts` has the browser's cookie. */
import { act, createElement, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AccountsError, createAccountsClient, type AccountsClient } from '../src/browser/accounts-client.js'
import { AccountPanel, SignInForm, UsersPanel } from '../src/browser/accounts-block.js'
import { AccountsProvider, SignedIn, SignedOut, useAccounts, useApiKeys, useDeleteAccount, useMembers, useSignIn, useUser, useWorkspaces } from '../src/browser/accounts-react.js'
import { openDb } from '../src/index.js'
import { phone } from './accounts-clients.js'
import { notesApp, ORIGIN } from './accounts-fixture.js'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
afterEach(() => { document.body.innerHTML = '' })

const open = async (options?: Parameters<typeof notesApp>[1]) => notesApp(await openDb(':memory:'), options)
/** Renders a component and hands back what its hook answers, as it is now. */
const mount = async <T,>(client: AccountsClient, use: () => T, around: (inside: ReactNode) => ReactNode = (inside) => inside) => {
  const seen = { now: undefined as T }
  const Probe = () => { seen.now = use(); return null }
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  await act(async () => { root.render(createElement(AccountsProvider, { client, children: around(createElement(Probe)) })) })
  return { host, seen, settle: async (work: () => unknown) => { await act(async () => { await work(); await new Promise((done) => setTimeout(done, 5)) }) } }
}

describe('the hooks', () => {
  it('take someone from an email to the app and out again', async () => {
    const at = await open()
    const client = phone(at).start()
    const { host, seen, settle } = await mount(client, () => ({ signIn: useSignIn(), user: useUser() }), (probe) => [
      createElement(SignedIn, { key: 'in', children: 'The app' }), createElement(SignedOut, { key: 'out', children: 'Sign in' }), createElement('div', { key: 'probe' }, probe),
    ])
    await settle(() => undefined)
    expect(host.textContent).toBe('Sign in')
    await settle(() => seen.now.signIn.sendCode('sam@example.com'))
    expect(seen.now.signIn).toMatchObject({ step: 'code', email: 'sam@example.com', resendIn: 30 })
    await settle(() => seen.now.signIn.verify('12'))
    expect(seen.now.signIn.error).toBeInstanceOf(AccountsError)
    await settle(() => seen.now.signIn.verify(at.codeTo('sam@example.com')))
    expect(host.textContent).toBe('The app')
    await settle(() => seen.now.user.signOut())
    expect(host.textContent).toBe('Sign in')
  })

  it('switch workspace, invite someone and make a key, each list following its changes', async () => {
    const at = await open()
    const client = phone(at).start()
    await client.sendCode('ana@example.com'); await client.verify('ana@example.com', at.codeTo('ana@example.com'))
    const { seen, settle } = await mount(client, () => ({ workspaces: useWorkspaces(), members: useMembers(), keys: useApiKeys(), accounts: useAccounts(), leave: useDeleteAccount() }))
    await settle(() => undefined)
    expect(seen.now.workspaces.workspaces).toHaveLength(1)
    let studio = ''
    await settle(async () => { studio = (await seen.now.workspaces.create('Studio')).id })
    expect(seen.now.workspaces.workspaces.map((one) => one.name)).toContain('Studio')
    await settle(() => seen.now.workspaces.switchTo(studio))
    expect(seen.now.workspaces.current?.name).toBe('Studio')
    await settle(() => seen.now.members.invite({ email: 'ben@example.com' }))
    expect(seen.now.members.invites.map((one) => one.email)).toEqual(['ben@example.com'])
    let key = ''
    await settle(async () => { key = (await seen.now.keys.create({ name: 'ci' })).key })
    expect(seen.now.keys.keys).toMatchObject([{ name: 'ci', workspace: { id: studio } }])
    expect(JSON.stringify(seen.now.keys.keys)).not.toContain(key)
    expect(await seen.now.leave.check()).toMatchObject({ possible: false, blockedBy: [{ id: studio }] })
    // Deleting the workspace it works in takes the device back to the user's own
    await settle(() => seen.now.workspaces.remove(studio))
    expect(seen.now.workspaces.current?.personal).toBe(true)
  })
})

describe('the screens', () => {
  it('shows an operator the selected account history and asks before ending all sessions', async () => {
    const at = await open()
    const person = await at.signIn('a-long-customer-name-for-narrow-screens@example.com')
    const client = createAccountsClient({ fetchImpl: (async (path: string, init?: RequestInit) =>
      at.app.request(ORIGIN + path, { ...init, headers: at.admin })) as typeof fetch })
    const { host, settle } = await mount(client, () => null, () => createElement(UsersPanel, {}))
    const press = async (label: string) => {
      const button = await vi.waitFor(() => {
        const found = [...host.querySelectorAll('button')].find((item) => item.textContent === label)
        expect(found).toBeTruthy()
        return found!
      })
      await settle(() => button.click())
    }
    await press('History')
    await vi.waitFor(() => expect(host.textContent).toContain('user.signed_in'))
    await press('Sign out devices')
    expect((await at.call('GET', '/api/account', person.phone)).status).toBe(200)
    await press('Confirm sign-out')
    await vi.waitFor(async () => expect((await at.call('GET', '/api/account', person.phone)).status, host.textContent ?? '').toBe(401))
  })

  it('sign someone in, show their account, and delete it after saying what goes', async () => {
    const at = await open()
    const client = phone(at).start()
    const { host, settle } = await mount(client, () => null, (probe) => [
      createElement(SignedOut, { key: 'out', children: createElement(SignInForm, { appName: 'Notes' }) }),
      createElement(SignedIn, { key: 'in', children: createElement(AccountPanel) }), createElement('i', { key: 'probe' }, probe),
    ])
    const press = (name: string) => settle(() => { const found = [...host.querySelectorAll('button')].find((one) => one.textContent === name); expect(found, `${name} in: ${host.textContent}`).toBeTruthy(); found!.click() })
    const type = (label: string, value: string) => settle(() => {
      const input = host.querySelector<HTMLInputElement>(`input${label}`)!
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const shows = async (text: string) => { for (let tries = 0; tries < 100 && !host.textContent!.includes(text); tries++) await settle(() => undefined); expect(host.textContent).toContain(text) }
    await shows('Sign in to Notes')
    await type('[type=email]', 'sam@example.com')
    await press('Continue')
    await shows('sam@example.com')
    await type('', at.codeTo('sam@example.com'))
    await press('Sign in')
    await shows('This one')
    await shows('No keys.')
    await client.fetch('/api/notes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"title":"One"}' })
    await type('[aria-label="What the key is for"]', 'Backup')
    await press('Make a key')
    await shows('shown only this once')
    expect(host.textContent).toMatch(/uk_/)
    await press('Done')
    expect(host.textContent).not.toMatch(/shown only this once/)
    await press('Delete…')
    await shows('This deletes the account and what is in it (notes: 1), at once and for good.')
    await press('Delete my account')
    await shows('Sign in to Notes')
    expect(client.getState().status).toBe('signedOut')
  })
})
