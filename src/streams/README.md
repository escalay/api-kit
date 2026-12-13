# streams

Long output followed by byte offset: one append-only log per job (a build, an export, a model's tokens), read three ways with the same offsets, so a client can switch between them without losing or repeating a byte. A cursor read answers JSON and long-polls for new bytes (`?wait=` or `Prefer: wait=N`), a live follow streams Server-Sent Events that resume by `Last-Event-ID`, and the raw log comes as text with HTTP Range.

## Use it when

- A job writes output while it runs and an agent or a browser wants to read it as it comes, or later from where it
  stopped.
- A status route should hold a poll until something changes (`Prefer: wait`), and answer `304` while nothing has.

## Don't use it when

- The work answers once at the end: a `202` run (STANDARD §9) is enough.
- The output is a list of records rather than bytes: page it with `pagination`.
- Many instances write and read one log on Workers: the log lives in one isolate's memory, so put it behind one
  holder (a Durable Object) or keep it on Node.

## Add it

```bash
npx @escalay/kit add streams
```

Needs `core`, which comes with it. An entry part: import `./kit/streams/index.js`, and on Node the file store from
`./kit/streams/node-file.js`.

## Wire it

### In an app made by `kit init`

`pnpm exec kit add streams --wire` registers `GET /api/v1/runs/{id}/output`.
Start the log when your handler starts a job. Return `output` to its caller.

```ts
import { startRun } from './features/streams/index.js'

const { log, output } = startRun(app, caller)
try {
  log.append(new TextEncoder().encode('Reading the catalog\n'))
  await buildCatalog(log)
} finally {
  log.end()
}
```

Only that caller can read the log. The generated feature holds up to 100 logs of 64 KiB each
and drops the oldest finished run first. A reader must reach the same app instance.
Use a Durable Object or a persistent log store for output shared across Workers or after restarts.

### Register a custom output route

```ts
import { applyWait, createLog, followLog, readQuery, readSlice, resumeOffset, serveText, SliceSchema, waitQuery, waitSeconds, type Log } from './kit/streams/index.js'
import { nodeLogFile } from './kit/streams/node-file.js'   // Node only

// The job writes; any number of readers read
const logs = new Map<string, Log>()
const startBuild = (id: string) => {
  const file = nodeLogFile(`data/logs/${id}.log`)
  const log = createLog({ file })
  logs.set(id, log)
  const child = spawn('make', ['all'])
  child.stdout.on('data', (chunk) => log.append(chunk))
  child.on('close', () => (log.end(), file.close()))
}

// routes.ts: one route, three content types
output: createRoute({ method: 'get', path: '/api/v1/builds/{id}/log', operationId: 'readBuildLog',
  description: 'JSON (default): a piece from `offset`; `wait` waits for new bytes. `Accept: text/event-stream`: follow it live, resume with `Last-Event-ID`. `Accept: text/plain`: the whole log, `Range: bytes=N-` resumes.',
  request: { params: z.object({ id: z.string() }), query: z.object({ ...readQuery, wait: waitQuery }) },
  responses: {
    200: { description: 'The log, as asked for.', content: {
      [HAL_JSON]: { schema: SliceSchema.extend({ _links: LinksSchema }) },
      'text/event-stream': { schema: z.string().openapi({ description: 'open, output, end events.' }) },
      'text/plain': { schema: z.string() } } },
    206: { description: 'The asked byte range.', content: { 'text/plain': { schema: z.string() } } },
    416: { description: 'A range past the end, or over bytes no longer kept (`X-First-Kept-Byte`).' },
    ...problemResponses(401, 404),
  } }),

// handlers.ts
const output: RouteHandler<Routes['output']> = async (c) => {
  const { id } = c.req.valid('param')
  const query = c.req.valid('query')
  const log = logs.get(id)
  if (!log) throw new ProblemError('not_found', { detail: `Build ${id} has no log.` })
  const accept = c.req.header('accept') ?? ''
  if (accept.includes('text/event-stream')) return followLog(c, log, { offset: resumeOffset(c, query.offset), end: () => ({ status: builds.get(id)?.status }) }) as never
  if (accept.includes('text/plain') && !accept.includes('json')) return (await serveText(c, log)) as never
  const seconds = waitSeconds(c, query.wait)
  applyWait(c, seconds)
  const slice = await readSlice(log, { offset: query.offset, limit: query.limit, waitSeconds: seconds, signal: c.req.raw.signal })
  const self = `/api/v1/builds/${id}/log`
  return c.json({ ...slice, _links: linksOf(originOf(c), {
    self: pathWith(self, { offset: slice.offset, limit: query.limit }),
    next: slice.eof ? null : pathWith(self, { offset: slice.nextOffset, limit: query.limit, wait: 25 }),
  }) }, 200)
}
```

### A status poll that waits for a change

The job's own `GET` holds a poll while it runs, says so, and answers `304` while nothing changed.

```ts
import { applyWait, etagOf, notModified, retryAfter, waitSeconds } from './kit/streams/index.js'

const get: RouteHandler<Routes['get']> = async (c) => {
  const { id } = c.req.valid('param')
  const seconds = waitSeconds(c, c.req.valid('query').wait)
  if (builds.get(id)?.status === 'running' && seconds) await waitForEnd(id, seconds)   // the app's own
  applyWait(c, seconds)
  const build = builds.get(id)!
  if (notModified(c, etagOf(build.status, logs.get(id)?.size ?? 0))) return c.body(null, 304)
  if (build.status === 'running') retryAfter(c, 2)
  return c.json(cardOf(build), 200)
}
```

### After a restart

A finished log left on disk is read again as a closed log: `storedLog(nodeLogFileReader(path))`. It holds no file
handle between reads.

## Options

| Option | Type | Default | What it does |
|---|---|---|---|
| `createLog({ ringBytes })` | number | 1 MiB | bytes kept in memory, the newest |
| `createLog({ file })` | `LogFile` | none | where the bytes that leave the ring are kept (`nodeLogFile(path)`); without one they are gone |
| `createLog({ fileCapBytes })` | number | 50 MiB | bytes the file may hold; past it only the ring keeps the newest |
| `readSlice(log, { offset, limit })` | number, number | 0, 64 KiB | where to start and how many bytes at most |
| `readSlice(log, { waitSeconds, signal })` | number, `AbortSignal` | 0, none | how long to wait for bytes past `offset`; the request's signal stops a wait when the client goes |
| `waitSeconds(c, query, fallback)` | number, number | none, 0 | the query's wait, else `Prefer: wait=N`, else `fallback`; `respond-async` is 0; capped at `MAX_WAIT_SECONDS` (25) |
| `followLog(c, log, { offset })` | number | 0 | where the follow starts: pass `resumeOffset(c, query.offset)` |
| `followLog(c, log, { heartbeatMs })` | number | 15 000 | how often a quiet stream gets a `: still running` comment |
| `followLog(c, log, { retryMs })` | number | 3 000 | the `retry:` a browser waits before reconnecting |
| `followLog(c, log, { end })` | `() => unknown` | `{ size }` | the `end` event's data, read when the log ends (an exit status, a summary) |

## Exports

From `./kit/streams/index.js` (Node and Workers):

| Export | What |
|---|---|
| `createLog(options)`, `Log`, `LogOptions`, `LogSlice`, `LogFile` | the log: `append`, `end`, `read(offset, limit)`, `waitPast(offset, ms, signal)`, `size`, `ended` |
| `storedLog(file)` | a closed log over bytes kept elsewhere (a file left before a restart) |
| `utf8Boundary(bytes)` | where bytes can be cut without splitting a UTF-8 character |
| `readSlice(log, options)`, `SliceSchema`, `Slice` | the cursor read and its JSON: `text`, `offset`, `nextOffset`, `size`, `skipped`, `eof`, `note` |
| `readQuery`, `DEFAULT_READ_BYTES`, `MAX_READ_BYTES` | `offset` and `limit` as query parameters (64 KiB by default, 1 MiB at most) |
| `serveText(c, log)` | the log as `text/plain`, `Range: bytes=N-` or `bytes=N-M` answered `206` |
| `followLog(c, log, options)`, `resumeOffset(c, query)`, `FollowOptions` | the live follow as Server-Sent Events, and the offset it resumes from (`Last-Event-ID` over `?offset=`) |
| `waitSeconds(c, query, fallback)`, `waitQuery`, `MAX_WAIT_SECONDS`, `applyWait(c, seconds)` | RFC 7240 `Prefer: wait` and its `?wait=` twin, and `Preference-Applied` |
| `retryAfter(c, seconds)`, `etagOf(...parts)`, `notModified(c, etag)` | `Retry-After` for work still going, a weak ETag over what changes, and the `If-None-Match` check that sets it |

From `./kit/streams/node-file.js` (Node only, kept out of `index.ts` so the folder runs on Workers):

| Export | What |
|---|---|
| `nodeLogFile(path)` | a `LogFile` that appends to `path` and reads at any position; `close()` when the log ends |
| `nodeLogFileReader(path)` | a finished log's file, read on demand, for `storedLog` |

## Flows

```mermaid
sequenceDiagram
  participant Agent
  participant Route
  participant Log
  Agent->>Route: GET …/log?offset=0&wait=25
  Route->>Log: waitPast(0, 25 s)
  Log-->>Route: bytes came, or the time is up
  Route-->>Agent: 200 { text, nextOffset, eof false }, _links.next
  Agent->>Route: GET _links.next.href (offset=nextOffset)
  Route-->>Agent: the next bytes, until eof true
```

```mermaid
sequenceDiagram
  participant Browser
  participant Route
  Browser->>Route: GET …/log, Accept text/event-stream
  Route-->>Browser: open, then output events (id = offset after each)
  Note over Browser,Route: the connection drops
  Browser->>Route: GET …/log, Last-Event-ID N
  Route-->>Browser: output events from N, then end
```

## Rules

- Offsets never move: re-reading one gives the same bytes, and the cursor read, the live follow and the text use the
  same ones.
- Text never splits a UTF-8 character: a cut one is left for the next read (`nextOffset` points at its first byte).
- Bytes no longer kept are said, never hidden: a read from there starts at the first kept byte with `skipped`; a range
  over them is a `416` with `X-First-Kept-Byte`.
- A wait is capped at 25 s (`MAX_WAIT_SECONDS`), the answer says what was applied (`Preference-Applied`), and a wait
  ends early when the client goes (`signal`).
- `Last-Event-ID` wins over `?offset=`: a reconnecting browser sends both.
- The text and the live follow are `no-store`; an app with `snapshotEtag` skips the log's routes, since a growing log
  is not a snapshot.
- Standard: `docs/STANDARD.md` §24

## Failure modes

| The caller sees | Why |
|---|---|
| `text` empty, `eof` false, a `note` naming the offset to read from | no new bytes in the wait: the job is still writing; read again from `nextOffset` with `wait=25` |
| `text` empty, `eof` true, "Nothing more: the log is complete." | everything was read and the log is closed |
| `skipped` above 0, `offset` past the asked one | the asked bytes left the ring and no file kept them |
| `416`, `Content-Range: bytes */*` (the total once ended) | the range starts past the end, or ends before it starts |
| `416` with `X-First-Kept-Byte` | the range starts at bytes no longer kept: ask from that byte |
| `X-Skipped-Bytes` on a whole-text answer | the start of the log is no longer kept: the text begins later |
| 400 on `offset`, `limit` or `wait` | negative, `limit` over 1 MiB, or `wait` over 25 |

## Limits

- A log lives in the memory of the process that writes it: the ring (1 MiB by default) plus an optional file (50 MiB
  by default). Readers must reach that process: one Node process, or one holder (a Durable Object) on Workers.
- `nodeLogFile` and `nodeLogFileReader` are Node only (`node:fs`); everything from `index.ts` runs on Node and
  Workers.
- A live follow holds a connection per reader; each read is at most 64 KiB per event.
- The `416` answers have no problem body: they answer a `text/plain` request, as RFC 9110 §15.5.17 describes.

## Tests

- `test/streams.test.ts`: the same bytes for the same offset, the ring with and without a file, `skipped`, UTF-8
  boundaries, the wait, notes, a stored log, Range and `416`, the live follow ending with `end`, resuming by
  `Last-Event-ID` without losing or repeating a byte, the heartbeat, `Prefer: wait` and its cap, `304` by ETag.
- `test/workers/smoke.test.ts`: the cursor read, the live follow and Range inside workerd.

## Upgrading

What changed between kit versions, and what to do: [docs/upgrading.md#streams](https://github.com/escalay/api-kit/blob/main/docs/upgrading.md#streams).
