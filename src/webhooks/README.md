# webhooks

Events posted to a URL. Every event the `events` part stores is offered to each webhook that wants its type and may see it; a delivery row is written first (the outbox), then sent through the kit's `Jobs`, signed as Standard Webhooks says, retried with backoff over 8 attempts, and a webhook whose deliveries keep failing is switched off. Signing uses Web Crypto, so the part runs on Node and Workers; on Workers deliveries go through a Cloudflare Queue (`queueJobs`), on a Node server without one through `timerJobs`.

## Use it when

- A script or service (not an agent in a loop) should hear within seconds that something happened: a build ended,
  an order shipped.
- Receivers need to check that a post came from the app, and that a replay is stale.

## Don't use it when

- The reader is an agent that can wait: give it the events feed with `wait` (the `events` part); it needs no public
  URL and misses nothing.
- Every event must reach the receiver exactly once: deliveries are at least once, so a receiver dedupes on
  `webhook-id`.

## Add it

```bash
npx @escalay/kit add webhooks
```

Needs `core`, `db` and `events`, which come with it. An entry part: import `./kit/webhooks/index.js`. On Workers, its
tables reach D1 through `scripts/migrations.ts` (`kit add` prints the line an older one lacks), and the app needs a
Queue binding (`JOBS`) with a consumer.

## Wire it

### In an app made by `kit init`

`pnpm exec kit add webhooks --wire` wires events and streams, migrates the outbox and schedules retries.
It adds `GET` and `POST /api/v1/webhooks` and `DELETE /api/v1/webhooks/{id}`.
The server rejects subscriptions until you approve an exact destination. In `createApp`, after registering
the features and before returning the app, call `allowReceiver` for each trusted receiver.

```ts
import { allowReceiver } from './features/webhooks/index.js'

await allowReceiver(app, 'https://hooks.example.com/builds', fetch)
```

Choose the HTTPS URL in trusted server code. Do not put credentials in the URL or let callers set the allowlist.
To subscribe, post `{ "url": "https://hooks.example.com/builds", "types": ["build.ended"] }` to the collection.
Save the signing secret from that response. Each caller can see and remove only their own subscriptions.

The generated service awaits the first delivery. Its outbox keeps delayed attempts until a sweep.
A timer on Node and a cron trigger on Workers sweep every minute. Use the queue setup below
for a busy service or to run deliveries outside the emitting request.

### Register a custom delivery queue

```ts
import { createEvents } from './kit/events/index.js'
import { createWebhooks, timerJobs, type DeliveryJob, type Webhooks, type WebhookRow } from './kit/webhooks/index.js'

const events = await createEvents(db)
// Node: a timer in this process; sweep() at start sends what was due while the server was down
let webhooks!: Webhooks
const jobs = timerJobs<DeliveryJob>((job) => webhooks.deliver(job.deliveryId))
webhooks = await createWebhooks({ db, events, jobs, enabled: () => flags.isOn('webhooks') })
await webhooks.sweep()
// A retry waiting when the server stopped is sent by a later sweep, once due
setInterval(() => void webhooks.sweep(), 60_000)
setInterval(() => void Promise.all([webhooks.prune(), events.prune()]), 3_600_000)

// POST /api/v1/webhooks: the secret is in this answer only
const cardOf = ({ secret: _secret, types, ...row }: WebhookRow) => ({ ...row, types: JSON.parse(types) as string[], active: !row.disabledAt })
const create: RouteHandler<Routes['create']> = async (c) => {
  const { url, types } = c.req.valid('json')
  const { webhook, secret } = await webhooks.subscribe({ url, types, owner: caller(c).name })
  showOnce(c, `This Idempotency-Key already made webhook ${webhook.id}; its secret was shown once. Lost it? Delete the webhook and make another.`)
  return c.json({ ...cardOf(webhook), secret }, 201, { location: `/api/v1/webhooks/${webhook.id}`, 'cache-control': 'no-store' })
}
```

On Workers, deliveries go through a Queue, and the `scheduled` handler sweeps and prunes:

```ts
// worker.ts
import { queueJobs } from './kit/index.js'
const appOf = (env: Env) => createApp({ db, jobs: queueJobs<DeliveryJob>(env.JOBS) }) // createWebhooks({ db, events, jobs })
export default {
  fetch: async (request, env, ctx) => (await appOf(env)).fetch(request, env, ctx),
  queue: async (batch: MessageBatch<DeliveryJob>, env) => {
    const { webhooks } = await partsOf(env)
    for (const message of batch.messages) await webhooks.deliver(message.body.deliveryId)
  },
  scheduled: async (_event, env) => {
    const { events, webhooks } = await partsOf(env)
    await webhooks.sweep()
    await Promise.all([webhooks.prune(), events.prune()])
  },
} satisfies ExportedHandler<Env, DeliveryJob>
```

A receiver checks each post with the body exactly as it came:

```ts
import { verifySignature } from './kit/webhooks/index.js'
app.post('/hooks/builds', async (c) => {
  const body = await c.req.text()
  if (!(await verifySignature(env.WEBHOOK_SECRET, c.req.raw.headers, body))) return c.body(null, 401)
  const { type, data } = JSON.parse(body)  // dedupe on c.req.header('webhook-id')
  return c.body(null, 204)
})
```

## Options

| Option | Type | Default | What it does |
|---|---|---|---|
| `db`, `events`, `jobs` | `Db`, `Events`, `Jobs<DeliveryJob>` | required | where the outbox lives, the feed it hears, how a delivery runs later |
| `fetch` | `(url, init) => Promise<Response>` | `globalThis.fetch` | how a delivery is sent (tests pass a receiver's `app.request`) |
| `backoffSeconds` | `number[]` | `BACKOFF_SECONDS` | seconds before each retry; its length plus one is the attempts a delivery gets |
| `disableAfter` | number | `DISABLE_AFTER` (8) | deliveries in a row that fail every attempt before the webhook is switched off |
| `timeoutMs` | number | 10,000 | how long one attempt may take |
| `retainDays` | number | 7 | delivered and failed deliveries older than this go at `prune()` |
| `enabled` | `() => Promise<boolean>` | always on | asked before an event is queued and before each send: false holds deliveries (a feature switch) |
| `subscribe({ url, types, owner })` | string, `string[]`, string | required, `[]` (every type), null | the URL, the types it wants, whose events it may get |
| `verifySignature(secret, headers, body, { toleranceSeconds, now })` | number, number | 300, `Date.now()` | how far the timestamp may be from now |

## Exports

From `./kit/webhooks/index.js` (Node and Workers; `timerJobs` only where a process outlives the request):

| Export | What |
|---|---|
| `createWebhooks(options)`, `Webhooks`, `WebhooksOptions` | `subscribe`, `list(owner)`, `get`, `remove`, `enable`, `deliveries(id, limit)`, `test(id)`, `deliver(deliveryId)`, `sweep()`, `prune()`, `typesOf(row)` |
| `WebhookRow`, `DeliveryRow`, `DeliveryJob` | a webhook (with its `secret`: never answer a row whole), a delivery (`body` is what was posted), a job |
| `BACKOFF_SECONDS`, `DISABLE_AFTER` | 5 s, 30 s, 5 min, 30 min, 2 h, 5 h, 10 h; 8 |
| `newWebhookSecret()`, `signature(secret, id, timestamp, body)`, `signedHeaders(secret, message)`, `verifySignature(...)` | Standard Webhooks signing and checking |
| `timerJobs(run)` | `Jobs` on a `setTimeout` in this process, with `stop()`: Node only in practice |
| `webhooksTable`, `deliveriesTable`, `WEBHOOKS_MIGRATIONS` | the Drizzle tables and their migration steps (`scripts/migrations.ts` reads them) |

## Flows

```mermaid
sequenceDiagram
  participant App
  participant Feed as events
  participant Outbox as webhook_deliveries
  participant Jobs
  participant Receiver
  App->>Feed: emit build.ended
  Feed->>Outbox: a pending row per webhook that wants it
  Outbox->>Jobs: send deliveryId
  Jobs->>Receiver: POST, signed (webhook-id = the event's id)
  Receiver-->>Jobs: 2xx delivered, else retried at the backoff
```

```mermaid
stateDiagram-v2
  [*] --> pending
  pending --> delivered: a 2xx answer
  pending --> pending: a failure with retries left
  pending --> failed: the last attempt fails, or the webhook is gone
  failed --> [*]
  delivered --> [*]
```

## Rules

- Each post is `{ type, timestamp, data }` (Standard Webhooks' envelope; `data` is the event without its owner), with
  `webhook-id` (the event's id, the same on every attempt), `webhook-timestamp` (Unix seconds) and
  `webhook-signature` (`v1,<base64 HMAC-SHA256 of id.timestamp.body>`).
- A secret is `whsec_` and 32 random bytes, answered once: the route that makes a webhook calls `showOnce`, and a
  list or a get never answers it.
- A 2xx delivers; anything else, a redirect too (never followed), a timeout or a network error is retried at
  `backoffSeconds`, then fails. Delivery is at least once.
- After `disableAfter` deliveries in a row fail every attempt, the webhook is switched off and a `webhook.disabled`
  event says so (to its owner); `enable(id)` puts it back. A success resets the count.
- A webhook with an owner gets that owner's events and everyone's (owner null); one without gets all.
- The outbox row is written before the job is sent, and an attempt claims its row while it runs: `sweep()`, called at
  start and on a schedule, sends every pending delivery whose time has come, so a restart (mid-backoff too), a lost
  job or webhooks switched back on lose nothing, and a second job for the same delivery sends nothing.
- Standard: `docs/STANDARD.md` §25

## Failure modes

| The caller sees | Why |
|---|---|
| a delivery `pending` with `lastError` and `nextAt` | the receiver failed; it is tried again at `nextAt` |
| a delivery `failed`, `lastError: answered 500` | every attempt failed |
| a delivery `failed`, `lastError: the webhook is off` | the webhook was switched off or removed before it ran |
| a delivery `pending` past its `nextAt` | `enabled()` says off, or no job ran it (a restart, a lost job): the next `sweep()` sends it |
| `answered 302` | the receiver redirected: give the final URL |
| a `webhook.disabled` event | `disableAfter` deliveries in a row failed: fix the receiver, then `enable(id)` |
| the receiver gets one event twice | its answer was lost or came after `timeoutMs`, so the attempt was retried: dedupe on `webhook-id` |
| `verifySignature` false | another secret, a body changed in transit (re-encoded JSON), or a timestamp over 5 minutes from now |

## Limits

- The URL is posted to as given: the part checks no host. An app that lets callers name URLs refuses private and
  local addresses itself before `subscribe`.
- Every event is offered to every active webhook in the emitting request: fine for hundreds of webhooks, not for
  hundreds of thousands.
- `timerJobs` keeps jobs in the process: on Workers a timer dies with the request, so use `queueJobs`. A Queue delays
  at most 12 hours, which covers `BACKOFF_SECONDS`.
- The secret is stored as given (it signs every delivery), so the database is as secret as it is.
- Runs on Node and Workers: Web Crypto, `fetch`, `AbortSignal.timeout`.

## Tests

- `test/webhooks.test.ts`: the specification's signature vector, verify with another body, secret or stale
  timestamp, the envelope and headers, retries at the backoff with one `webhook-id`, a redirect as a failure,
  giving up, switching off and `enable`, the reset on success, the owner rule, `enabled` holding and `sweep`, a
  restart before the first attempt and mid-backoff, a job early or twice and a sweep during an attempt sending
  nothing, `test`, `list`, `remove`, `prune`, `timerJobs`.
- `test/workers/events.test.ts`: a signed delivery through `Jobs` verified inside workerd, and `queueJobs`' delays.

## Upgrading

What changed between kit versions, and what to do: [docs/upgrading.md#webhooks](https://github.com/escalay/api-kit/blob/main/docs/upgrading.md#webhooks).
