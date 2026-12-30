import { useEffect, useState } from 'react'
import type { z } from 'zod'
import type { Print } from '../src/prints'
import { createBoardsClient, boardRef } from './kit/browser/boards-client'
import { useBoards } from './kit/browser/boards-react'
import { createSearchClient } from './kit/browser/search-client'
import { VectorSearch } from './kit/browser/vector-search-block'
import { createFeaturesClient } from './kit/browser/switches-client'
import { FeaturesProvider, Feature } from './kit/browser/switches-react'
import { FeatureSwitches } from './kit/browser/switches-block'
import { createSharingClient } from './kit/browser/sharing-client'
import { SharePanel } from './kit/browser/sharing-block'
import { createAccountsClient } from './kit/browser/accounts-client'
import { AccountsProvider, SignedIn, SignedOut } from './kit/browser/accounts-react'
import { AccountPanel, SignInForm } from './kit/browser/accounts-block'
import { Button } from './components/ui/button'
import { Input } from './components/ui/input'
import { Artwork } from './Artwork'
import { Studio } from './Studio'

type Item = z.infer<typeof Print>
const search = createSearchClient<Item>({ path: '/api/v1/search', similarPath: '/api/v1/prints/{id}/similar' })
const boards = createBoardsClient<Item>()
const sharing = createSharingClient()
const features = createFeaturesClient()
const accounts = createAccountsClient()

type Page = { _embedded: { prints: Item[] }; _links: { next?: { href: string } } }
const catalog = '/api/v1/prints'

function Collection() {
  const { boards: all, create, error, reload } = useBoards(boards)
  const [picked, setPicked] = useState('')
  const [saved, setSaved] = useState<Item[]>([])
  const [items, setItems] = useState<Item[]>([])
  const [next, setNext] = useState<string>()
  const [adding, setAdding] = useState(false)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState('')
  const [tab, setTab] = useState('Collection')
  const board = all.find((b) => b.id === picked) ?? all[0]
  const [name, setName] = useState('')
  const guard = async (action: () => Promise<void>) => {
    setBusy(true)
    setFailure('')
    try {
      await action()
    } catch (e) {
      setFailure(e instanceof Error ? e.message : 'Could not finish the request.')
    } finally {
      setBusy(false)
    }
  }
  const browse = async (url: string) => {
    const response = await fetch(url)
    if (!response.ok) throw Error('Could not load the collection. Reload to try again.')
    const page: Page = await response.json()
    setItems((rows) => (url === catalog ? page._embedded.prints : [...rows, ...page._embedded.prints]))
    const cursor = page._links.next && new URL(page._links.next.href).searchParams.get('cursor')
    setNext(cursor ? catalog + '?cursor=' + encodeURIComponent(cursor) : undefined)
  }
  useEffect(() => {
    void guard(() => browse(catalog))
  }, [])
  useEffect(() => {
    if (!board) return
    let stale = false
    setSaved([])
    void boards
      .get(board.id)
      .then((result) => {
        if (!stale) setSaved(result.entries?.flatMap((row) => (row.item ? [row.item] : [])) ?? [])
      })
      .catch((e) => {
        if (!stale) setFailure(e.message)
      })
    return () => {
      stale = true
    }
  }, [board?.id])
  const card = (print: Item) => {
    const selected = saved.some((item) => item.id === print.id)
    const toggle = async () => {
      if (!board) return
      const ref = boardRef('print', print.id)
      if (selected) await boards.unsave(board.id, ref)
      else await boards.save(board.id, ref)
      setPicked(board.id)
      setSaved((list) => (selected ? list.filter((i) => i.id !== print.id) : [print, ...list]))
      await reload()
    }
    return (
      <article className="print">
        <Artwork {...print} />
        <div className="caption">
          <div>
            <h2>{print.title}</h2>
            <p>
              {print.color} / {print.shape}
            </p>
          </div>
          <button
            type="button"
            disabled={!board || busy}
            title={selected ? 'Remove from board' : 'Save to board'}
            aria-pressed={selected}
            aria-label={(selected ? 'Remove ' : 'Save ') + print.title}
            onClick={() => void guard(toggle)}
          >
            <svg
              width="20"
              height="22"
              viewBox="0 0 20 22"
              fill={selected ? 'currentColor' : 'none'}
              aria-hidden="true"
            >
              <path d="M4 3h12v16l-6-4-6 4z" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" />
            </svg>
          </button>
        </div>
      </article>
    )
  }
  return (
    <>
      <header className="mast">
        <a href="/app/" className="wordmark">
          <img width="29" height="29" src="/icon.svg" alt="" />
          Forma
        </a>
        <nav aria-label="Catalog">
          {['Collection', 'Board', 'Sharing', 'Studio', 'Account'].map((item) => (
            <button
              key={item}
              aria-current={tab === item ? 'page' : undefined}
              onClick={() => {
                setFailure('')
                setTab(item)
              }}
            >
              {item}
              {item === 'Board' ? ' (' + saved.length + ')' : ''}
            </button>
          ))}
        </nav>
        <a className="docs" href="/docs">
          API docs ↗
        </a>
      </header>
      <main>
        <div className="title">
          <h1>
            {tab === 'Collection'
              ? 'Print collection'
              : tab === 'Board'
                ? 'Saved prints'
                : tab === 'Sharing'
                  ? 'Share a board'
                  : tab === 'Studio'
                    ? 'Studio settings'
                    : 'Your account'}
          </h1>
          {!['Studio', 'Account'].includes(tab) &&
            (adding ? (
              <form
                onSubmit={(event) => {
                  event.preventDefault()
                  void guard(async () => {
                    const made = await create(name.trim())
                    setPicked(made.id)
                    setName('')
                    setAdding(false)
                  })
                }}
                className="flex items-center gap-2"
              >
                <Input
                  autoFocus
                  maxLength={70}
                  aria-label="Board name"
                  placeholder="Board name"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                />
                <Button type="submit" disabled={!name.trim() || busy}>
                  Create
                </Button>
                <Button variant="ghost" onClick={() => setAdding(false)}>
                  Cancel
                </Button>
              </form>
            ) : (
              <div className="chooser">
                <select
                  aria-label="Active board"
                  value={board?.id ?? ''}
                  disabled={busy}
                  onChange={(event) => setPicked(event.target.value)}
                >
                  {all.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name}
                    </option>
                  ))}
                </select>
                <Button variant="outline" aria-label="New board" title="New board" onClick={() => setAdding(true)}>
                  +
                </Button>
              </div>
            ))}
        </div>
        {(failure || error) && <p role="alert">{failure || error?.detail}</p>}
        {tab === 'Collection' && (
          <Feature name="search" off={<p>Search is off. Turn it on in Studio.</p>}>
            <VectorSearch
              className="finder"
              client={search}
              getKey={(print) => print.id}
              renderResult={({ item }) => card(item)}
              placeholder="Search by color, shape or title"
            />
          </Feature>
        )}
        {(tab === 'Collection' || tab === 'Board') && (
          <section className="gallery" aria-label={tab}>
            {tab === 'Board' && saved.length === 0 && (
              <div className="empty">
                <p>Use the bookmark on a print to save it to this board.</p>
                <Button onClick={() => setTab('Collection')}>Browse prints</Button>
              </div>
            )}
            <ul className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4">
              {(tab === 'Board' ? saved : items).map((p) => (
                <li key={p.id}>{card(p)}</li>
              ))}
            </ul>
            {tab === 'Collection' && next && (
              <Button className="more" disabled={busy} variant="outline" onClick={() => void guard(() => browse(next))}>
                Load more prints
              </Button>
            )}
          </section>
        )}
        {tab === 'Sharing' && <SharePanel client={sharing} space={board?.id ?? null} className="sharing" />}
        {tab === 'Account' && (
          <AccountsProvider client={accounts}>
            <SignedOut>
              <SignInForm appName="Forma" />
            </SignedOut>
            <SignedIn>
              <AccountPanel />
            </SignedIn>
          </AccountsProvider>
        )}
        {tab === 'Studio' && (
          <div className="settings">
            <FeatureSwitches canSwitch />
            <Studio />
          </div>
        )}
      </main>
      <footer>
        <span>Local preview</span>
        <a href="/llms.txt">Agent guide ↗</a>
        <a href="/openapi.json">OpenAPI ↗</a>
      </footer>
    </>
  )
}

/** Renders the catalog after the local session starts. @example createRoot(root).render(<App />) */
export const App = () => (
  <FeaturesProvider client={features}>
    <Collection />
  </FeaturesProvider>
)
