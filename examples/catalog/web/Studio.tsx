import { useEffect, useState } from 'react'
import { Button } from './components/ui/button'
import { Input } from './components/ui/input'

type Key = { id: string; name: string }
type Activity = { events: { seq: number; type: string }[]; deliveries: { id: string; status: string }[] }

/** Manage local keys and inspect the startup job. @example <Studio/> */
export function Studio() {
  const [keys, setKeys] = useState<Key[]>([])
  const [name, setName] = useState('')
  const [once, setOnce] = useState('')
  const [error, setError] = useState('')
  const [activity, setActivity] = useState<Activity>()
  const [pending, setPending] = useState(false)
  const refresh = async () => {
    const [access, feed] = await Promise.all([fetch('/api/keys'), fetch('/api/v1/events')])
    if (!access.ok || !feed.ok) throw Error('Could not load activity or keys.')
    setKeys((await access.json())._embedded.keys)
    setActivity(await feed.json())
  }
  const load = () => void refresh().catch((e) => setError(e.message))
  useEffect(load, [])
  const change = async (id?: string) => {
    setPending(true)
    setError('')
    setOnce('')
    try {
      const answer = await fetch(
        '/api/keys' + (id ? '/' + encodeURIComponent(id) : ''),
        id
          ? { method: 'DELETE' }
          : {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ name, scopes: ['read'] }),
            },
      )
      if (!answer.ok) throw Error((await answer.json()).detail)
      if (!id) {
        setOnce((await answer.json()).key)
        setName('')
      }
      await refresh()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not update keys.')
    } finally {
      setPending(false)
    }
  }
  return (
    <div className="studio">
      <h2>Read-only keys</h2>
      <p>
        Connect an MCP client to <code>{location.origin}/mcp</code> with a bearer key.
      </p>
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault()
          void change()
        }}
      >
        <Input
          value={name}
          maxLength={40}
          pattern="[a-z0-9][a-z0-9-]*"
          aria-label="Key name"
          placeholder="client-name"
          onChange={(e) => setName(e.target.value)}
        />
        <Button type="submit" disabled={!name || pending}>
          Create key
        </Button>
      </form>
      {error && <p role="alert">{error}</p>}
      {once && (
        <div className="receipt">
          <p>Copy this key now. It appears only once.</p>
          <code>{once}</code>
          <Button variant="link" onClick={() => setOnce('')}>
            Done
          </Button>
        </div>
      )}
      {keys.map((key) => (
        <div key={key.id} className="flex items-center justify-between">
          {key.name}
          <Button disabled={pending} size="sm" variant="destructive" onClick={() => void change(key.id)}>
            Revoke
          </Button>
        </div>
      ))}
      <h2>Latest activity</h2>
      <p>
        {activity?.events.at(-1)?.type ?? 'No events'} / Webhook {activity?.deliveries[0]?.status ?? 'not sent'}
      </p>
      <div className="flex items-center flex-wrap gap-3">
        <Button size="sm" variant="outline" onClick={load}>
          Refresh
        </Button>
        <a href="/api/v1/proof/output">Proof log ↗</a>
        <a href="/api/telemetry">Usage report ↗</a>
      </div>
    </div>
  )
}
