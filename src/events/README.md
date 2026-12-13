# events

An event feed: what happened, in order. Each event is a row numbered by `seq`; a reader asks for the ones after the last `seq` it saw, waiting for the next when there is none yet, or follows the feed live over Server-Sent Events, where each event's `id` is its `seq`. In-process listeners hear each event once it is stored, so one feed serves agents, the `webhooks` part and the app's own reactions. Runs on Node and Workers.

## Use it when

- Agents or scripts need to learn what changed (a build ended, an order shipped, a key is about to expire) without
  polling each resource, and must not miss anything between two looks.
- Several parts of the app react to the same happening (end a resource's children, post a webhook).

## Don't use it when

- You need one job's output as it is written: that is a byte log (the `streams` part).
- You need a durable queue of work to do: an event says what happened; work to do later goes through `Jobs`
  (`queueJobs` on Workers).

## Add it

```bash
npx @escalay/kit add events
```

Needs `core` and `db`, which come with it; the route below takes `?wait=` and `Prefer: wait` from `streams`
(`npx @escalay/kit add streams`). An entry part: import `./kit/events/index.js`. On Workers, its table
reaches D1 through `scripts/migrations.ts` (`kit add` prints the line an older one lacks).

## Wire it

### In an app made by `kit init`

`pnpm exec kit add events --wire` adds the streams feature, the `list_events` MCP tool,
`GET /api/v1/events` and an hourly cleanup. The same caller filter applies to JSON pages and live streams.
Emit an event when your feature changes something.

```ts
import { eventsOf } from './features/events/index.js'
import { activityOwner } from './features/streams/index.js'

await eventsOf(app).emit('build.ended', {
  owner: activityOwner(caller),
  subject: build.id,
  data: { status: 'done' },
})
```

Omit `owner` only for events every authenticated reader and subscriber may see.
The feed keeps seven days or 100,000 rows, whichever comes first.

### Register a custom feed

```ts
import { createEvents, followEvents, resumeAfter, type AppEvent, type EventQuery } from './kit/events/index.js'
import { applyWait, waitSeconds } from './kit/streams/index.js'   // ?wait= and Prefer: wait: `kit add streams`

const events = await createEvents(db) // migrates the events table
await events.emit('build.ended', { subject: build.id, scope: project.id, owner: caller.name, data: { status: 'done' } })
events.on((event) => { if (event.type === 'build.ended') archiveSteps(event.subject) })

// GET /api/v1/events?after=&type=&wait=: a page after `after`, or the live feed
const list: RouteHandler<Routes['list']> = async (c) => {
  const query = c.req.valid('query')
  const filter: EventQuery = { after: query.after, scope: query.project, types: query.type, owner: caller(c).name }
  if ((c.req.header('accept') ?? '').includes('text/event-stream')) return followEvents(c, events, { ...filter, after: resumeAfter(c, query.after) }) as never
  const seconds = waitSeconds(c, query.wait)
  applyWait(c, seconds)
  const page = await events.read(filter, { waitSeconds: seconds, signal: c.req.raw.signal })
  return c.json({ events: page.events, nextAfter: page.nextAfter, _links: linksOf(originOf(c), {
    self: pathWith('/api/v1/events', { after: query.after }),
    next: pathWith('/api/v1/events', { after: page.nextAfter, wait: 25 }),
  }) }, 200)
}
```

Call `events.prune()` on a schedule (a `setInterval` on Node, the `scheduled` handler on Workers): events older than
`retainDays` and the oldest past `maxRows` go. A reader that only wants what happens from now on starts after
`await events.latest()`.

## Options

| Option | Type | Default | What it does |
|---|---|---|---|
| `createEvents(db, { retainDays })` | number | 7 | events older than this go at `prune()` |
| `createEvents(db, { maxRows })` | number | 100,000 | the most kept; the oldest go first at `prune()` |
| `createEvents(db, { pollMs })` | number | 2,000 | how often a waiting read re-reads the table, for events another instance stored; 0 never does (one instance only) |
| `emit(type, { subject, scope, owner, data })` | string, string, string, string, object | null, `subject`, null, `{}` | what it is about, what it belongs to, who may see it (null: everyone), what changed |
| `read(filter, { waitSeconds, signal })` | number, `AbortSignal` | 0, none | how long to wait for a first match; the request's signal ends the wait when the client goes |
| `EventQuery` `after`, `types`, `subject`, `scope`, `owner`, `limit` | | 0, all, any, any, all, 100 | which events: `owner` reads that caller's and everyone's |
| `followEvents(c, events, filter, { heartbeatMs })` | number | 15,000 | how often a quiet stream gets a `: quiet` comment |
| `followEvents(c, events, filter, { retryMs })` | number | 3,000 | the `retry:` a browser waits before reconnecting |

## Exports

From `./kit/events/index.js` (Node and Workers):

| Export | What |
|---|---|
| `createEvents(db, options)`, `Events`, `EventsOptions` | the feed: `emit`, `read`, `latest`, `prune`, `on` (returns the way to stop) |
| `AppEvent`, `EventQuery` | one stored event (`seq`, `id`, `type`, `subject`, `scope`, `owner`, `data`, `at`), and a read's filter |
| `followEvents(c, events, filter, options)`, `FollowEventsOptions` | the live feed as Server-Sent Events |
| `resumeAfter(c, query)` | where a follow resumes: `Last-Event-ID` over `?after=` |
| `eventsTable`, `EVENTS_MIGRATIONS` | the Drizzle table and its migration steps (`scripts/migrations.ts` reads them) |

## Flows

```mermaid
sequenceDiagram
  participant Agent
  participant Route
  participant Feed
  Agent->>Route: GET /api/v1/events?after=41&wait=25
  Route->>Feed: read after 41, wait 25 s
  Note over Feed: an emit in this process wakes it at once, another instance's within pollMs
  Feed-->>Route: events 42 and 43
  Route-->>Agent: 200 events, nextAfter 43, _links.next
  Agent->>Route: GET _links.next.href (after=43)
```

```mermaid
sequenceDiagram
  participant Browser
  participant Route
  Browser->>Route: GET /api/v1/events, Accept text/event-stream
  Route-->>Browser: open, then one event per row (id = seq)
  Note over Browser,Route: the connection drops after id 43
  Browser->>Route: GET /api/v1/events, Last-Event-ID 43
  Route-->>Browser: events from 44 on
```

## Rules

- `type` is `<noun>.<past-tense verb>` (`build.ended`, `order.shipped`); `data` says what changed, never the whole
  resource.
- `subject` is the thing it is about and `scope` what it belongs to (a build step's events carry its build), so one
  filter reads a resource's whole story. `scope` defaults to `subject`.
- `owner` null means everyone may see it; a reader with an owner sees its own and everyone's. Pass the caller's name
  as `owner` on every read a caller makes.
- `seq` only grows. A read gives `nextAfter` whether or not it found any, so a loop of `after = nextAfter` never
  misses or repeats one.
- A wait answers the moment an event is stored in this process, and within `pollMs` when another instance stored it.
- A live follow's `id` is the `seq`; `Last-Event-ID` wins over `?after=`, as a reconnecting browser sends both. The
  feed is `no-store`.
- Listeners run after the event is stored, one at a time; one that throws is logged and the rest still run.
- Standard: `docs/STANDARD.md` §25

## Failure modes

| The caller sees | Why |
|---|---|
| `events: []` and `nextAfter` equal to `after` | nothing new in the wait: read again from `nextAfter` |
| a wait that answers up to `pollMs` late | the event was stored by another instance (another server, another Worker isolate) |
| a gap in `seq` after a `prune` | the events before it were older than `retainDays` or past `maxRows`; start after `latest()` |
| the live feed sends `: quiet` comments only | nothing matched the filter yet; the comment keeps proxies from closing it |
| an event the caller should not see | a read without `owner`: pass the caller's name |

## Limits

- SQLite and D1 serialize writes. PostgreSQL takes a transaction lock before assigning each event's sequence
  number so a reader cannot skip an earlier uncommitted event. Reads use the primary key and `(scope, seq)`.
  A filter on `subject` or `types` alone scans what is after `after`.
- The instant wake is in-process. Across instances (several Node servers, Worker isolates) a wait sees a new event
  within `pollMs`, each poll one query.
- A live follow holds a connection and polls while quiet; on Workers each follow is one request held open.
- Listeners (`on`) are in-process: a listener on one instance never hears an emit on another.
- Runs on Node and Workers alike: nothing at global scope, no Node built-ins.

## Tests

- `test/events.test.ts`: order and `after`, a wait woken by an emit, a wait that sees another instance's event within
  `pollMs`, giving up and an aborted signal, filters and the owner rule, listeners after the write and one that
  throws, pruning by count and age, the live follow (open, ids, `Last-Event-ID`, a new event, the heartbeat).
- `test/workers/events.test.ts`: emit, a waiting read and the live follow inside workerd, on D1.

## Upgrading

What changed between kit versions, and what to do: [docs/upgrading.md#events](https://github.com/escalay/api-kit/blob/main/docs/upgrading.md#events).
