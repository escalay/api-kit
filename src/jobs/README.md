# jobs

Native Cloudflare Queues and Cron or a Node pg-boss runner with a PostgreSQL drain ledger.

## Use it when

The same application needs durable jobs on Workers and Node.

## Don't use it when

For a local test with no database, use memoryJobs from core.

## Add it

```sh
npx @escalay/kit add jobs --install
```

## Wire it

`kit add jobs --wire` writes `src/bindings/jobs.ts`. Supply the settings at the runtime boundary.

```ts
import { durableJobs, initializeJobs } from './kit/jobs/index.js'
await initializeJobs(pool, 'cloudflare')
const jobs = durableJobs(pool, 'cloudflare', env.JOBS)
await jobs.send({ type: 'sweep' })
```

## Options

| Option | Type | Default | What it does |
|---|---|---|---|
| delaySeconds | number | 0 | Defer delivery up to 43,200 seconds |

## Exports

`index.ts` exports durableJobs, initializeJobs, pruneJobs, backlog, consumeBatch, Paused, bossJobs (node.ts), switchRuntime (switch.ts).

## Flows

```mermaid
flowchart LR
  App --> Binding --> Ledger --> Queue
```

## Rules

Standard: `docs/STANDARD.md` §26

## Failure modes

| The caller sees | Why |
|---|---|
| Paused | Admission closed for a move or this runtime is inactive |

## Limits

One application per PostgreSQL database. Jobs require idempotent handlers. Keep work under the ten-minute lease. Unconfirmed or permanently failed deliveries block a move until reconciled.

## Tests

Run `pnpm test` in the kit. Set PG_TEST_URL to a disposable database for test/durable-jobs.test.ts.

## Upgrading

See [docs/upgrading.md#jobs](../../docs/upgrading.md#jobs).
