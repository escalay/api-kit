import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { createApp } from '../src/app'
import { generateOAuthKey, hashApiKey, testDb } from '../src/kit'
import { boards, itemRef } from './lib/boards'
import { useBoards, useItemBoards } from './lib/use-boards'
import { useSearch, useSimilar } from './lib/use-search'
import { useSharing } from './lib/use-sharing'
import { createAppRouter } from './router'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

test('the browser uses its session to search, manage switches, invite and save real notes', async () => {
  const app = await createApp({
    db: await testDb(),
    env: {
      API_KEYS: 'tester:' + hashApiKey('test-key'),
      OAUTH_SIGNING_KEY: await generateOAuthKey(),
      SHARING_SECRET: 'thirty-two bytes for a local test fixture',
      PUBLIC_ORIGIN: 'https://api.test',
    },
  })
  const call = (path: string, init?: RequestInit) =>
    app.request('https://api.test' + path, { ...init, headers: { ...init?.headers, authorization: 'Bearer test-key' } })
  const add = async (title: string) => {
    const response = await call('/api/notes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title }) })
    expect(response.status).toBe(201)
    return (await response.json()).id as string
  }
  const id = await add('Orange sketch')
  const other = await add('Orange print')
  const paths: string[] = []
  vi.stubGlobal('fetch', (input: string, init?: RequestInit) => {
    paths.push(input)
    expect(input).toMatch(/^\/api\//)
    expect(new Headers(init?.headers).has('authorization')).toBe(false)
    return call(input, init)
  })
  const queryClient = new QueryClient()
  const router = createAppRouter(queryClient, createMemoryHistory({ initialEntries: ['/app/'] }))
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  )
  const search = await screen.findByRole('searchbox')
  fireEvent.change(search, { target: { value: 'sketch' } })
  expect((await screen.findByRole('link', { name: 'Orange sketch' })).getAttribute('href')).toBe('/api/notes/' + id)
  expect(screen.queryByRole('button', { name: 'Picture' })).toBeNull()
  fireEvent.click(await screen.findByRole('switch', { name: 'Digest: on' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Switch off' }))
  expect(await screen.findByRole('switch', { name: 'Digest: off' })).toBeTruthy()
  const spaces = await screen.findByRole('combobox', { name: 'Recent notes' })
  fireEvent.change(spaces, { target: { value: id } })
  expect(await screen.findByText('Share Orange sketch')).toBeTruthy()
  fireEvent.change(spaces, { target: { value: 'other' } })
  expect(screen.queryByText('Share Orange sketch')).toBeNull()
  fireEvent.change(screen.getByLabelText('Note ID'), { target: { value: other } })
  fireEvent.click(screen.getByRole('button', { name: 'Open' }))
  expect(await screen.findByText('Share Orange print')).toBeTruthy()
  const owner = renderHook(() => useSharing(id))
  await waitFor(() => expect(owner.result.current.status).toBe('ready'))
  expect(owner.result.current.sharing?.title).toBe('Orange sketch')
  const list = renderHook(() => useBoards())
  await waitFor(() => expect(list.result.current.status).toBe('ready'))
  await act(async () => { await list.result.current.create('Favorites') })
  const holding = renderHook(() => useItemBoards(id))
  const boardId = list.result.current.boards[0]!.id
  await act(async () => { await holding.result.current.save(boardId) })
  expect(holding.result.current.holding.has(boardId)).toBe(true)
  expect((await boards.get(boardId)).entries?.[0]?.ref).toBe(itemRef(id))
  const matches = renderHook(() => useSearch())
  act(() => matches.result.current.setWords('print'))
  await waitFor(() => expect(matches.result.current.results[0]?.item.id).toBe(other))
  const similar = renderHook(() => useSimilar(id))
  await waitFor(() => expect(similar.result.current.results[0]?.item.id).toBe(other))
  expect(paths.some((path) => path.startsWith('/api/search?') && path.includes('by=meaning'))).toBe(true)
})
