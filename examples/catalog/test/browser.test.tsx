// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, vi } from 'vitest'
import { cleanup, render, screen, fireEvent, waitFor } from '@testing-library/react'
import { App } from '../web/App.js'
import { createExpoAccountsClient } from '../web/kit/browser/accounts-expo'
import { createApp } from '../src/app.js'
import { openDb, hashApiKey, parseApiKeys } from '../src/kit/index.js'
import { scenarios } from './scenarios.js'

const check = scenarios('browser')
check(['accounts-expo'], 'cancels the native provider before opening a session', async () => {
  const client = createExpoAccountsClient({
    url: 'https://catalog.test',
    storage: { getItemAsync: async () => null, setItemAsync: async () => {}, deleteItemAsync: async () => {} },
    google: { signIn: async () => ({ type: 'cancelled' }) },
  })
  await expect(client.signInWith('google')).rejects.toMatchObject({ reason: 'cancelled' })
})
const mails: { subject: string }[] = []
beforeEach(async () => {
  const publicOrigin = 'http://localhost:4400'
  const { app } = await createApp({
    db: await openDb(':memory:'),
    publicOrigin,
    keys: parseApiKeys('owner:' + hashApiKey('test')),
    sendMail: async (mail) => void mails.push(mail),
  })
  let visitor = ''
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers)
    // happy-dom hides cookies: an account's session travels as a phone's does
    headers.set('authorization', 'Bearer ' + (visitor && url.startsWith('/api/account') ? visitor : 'test'))
    const answer = await app.request(new URL(url, publicOrigin).href, { ...init, headers })
    visitor = answer.headers.get('set-auth-token') ?? visitor
    return answer
  })
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

check(
  ['boards-client', 'boards-react', 'search-client', 'search-react', 'vector-search-ui'],
  'searches by color and saves a print to the active board',
  async () => {
    render(<App />)
    await screen.findByText('Studio picks')
    fireEvent.change(await screen.findByRole('searchbox'), { target: { value: 'orange' } })
    await screen.findByText('2 matches, best first')
    const save = (await screen.findAllByRole('button', { name: 'Save Solar orbit' }))[0]!
    fireEvent.click(save)
    fireEvent.click(await screen.findByRole('button', { name: 'Board (1)' }))
    expect(screen.getByText('Solar orbit')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Remove Solar orbit' }))
    await screen.findByRole('button', { name: 'Board (0)' })
  },
)

check(
  ['sharing-client', 'sharing-react', 'sharing-ui'],
  'makes and revokes an invitation from the sharing panel',
  async () => {
    render(<App />)
    fireEvent.click(screen.getByText('Sharing'))
    fireEvent.change(await screen.findByLabelText('Who it is for'), { target: { value: 'Guest' } })
    fireEvent.click(screen.getByText('Make an invite'))
    fireEvent.click(await screen.findByText('Done'))
    fireEvent.click(await screen.findByText('Revoke'))
    await screen.findByText('Revoked')
  },
)

check(
  ['switches-client', 'switches-react', 'switches-ui'],
  'switches off search and updates the collection page',
  async () => {
    render(<App />)
    fireEvent.click(screen.getByText('Studio'))
    fireEvent.click(await screen.findByRole('switch', { name: 'Print search: on' }))
    fireEvent.click(await screen.findByText('Switch off'))
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Print search: off' })).toBeTruthy())
    fireEvent.click(screen.getByText('Collection'))
    await screen.findByText('Search is off. Turn it on in Studio.')
  },
)

check(
  ['accounts-client', 'accounts-react', 'accounts-ui'],
  'signs a visitor in with a mailed code and makes them a key',
  async () => {
    render(<App />)
    fireEvent.click(screen.getByText('Account'))
    fireEvent.change(await screen.findByPlaceholderText('you@example.com'), { target: { value: 'sam@example.com' } })
    fireEvent.click(screen.getByText('Continue'))
    const code = await screen.findByLabelText('Type the 6 digits we sent to sam@example.com.')
    fireEvent.change(code, { target: { value: mails.at(-1)!.subject.slice(0, 6) } })
    fireEvent.click(screen.getByText('Sign in'))
    fireEvent.change(await screen.findByLabelText('What the key is for'), { target: { value: 'Backup' } })
    fireEvent.click(screen.getByText('Make a key'))
    await screen.findByText('Copy it now. It is shown only this once.')
  },
)
