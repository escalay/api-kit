// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, vi } from 'vitest'
import { cleanup, render, screen, fireEvent, waitFor } from '@testing-library/react'
import { App } from '../web/App.js'
import { createApp } from '../src/app.js'
import { openDb, hashApiKey, parseApiKeys } from '../src/kit/index.js'
import { scenarios } from './scenarios.js'

const check = scenarios('browser')
beforeEach(async () => {
  const publicOrigin = 'http://localhost:4400'
  const { app } = await createApp({
    db: await openDb(':memory:'),
    publicOrigin,
    keys: parseApiKeys('owner:' + hashApiKey('test')),
  })
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers)
    headers.set('authorization', 'Bearer test')
    return app.request(new URL(url, publicOrigin).href, { ...init, headers })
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
