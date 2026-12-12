# db

Each feature's `repo.ts` runs the same Drizzle queries on SQLite, Turso, D1 and PostgreSQL. Choose the database at the app's entry point with `openDb`.

## Use it when

- The app keeps state of its own: features, OAuth rows, boards, keys, the team, switches.
- The guards (idempotency answers, rate limits) must be shared by every instance: `dbGuardStore(db)`, required on
  Workers.

## Don't use it when

- The data is a read-only catalog (a built store, JSON in memory): it stays behind its own store module, not `db`.
- OAuth needs atomic writes. Use the database store for those rows. Workers KV can return stale grants.

## Add it

```bash
npx @escalay/kit add db
```

Needs `core` and `drizzle-orm` (0.45). Node includes SQLite. Workers can use a D1 binding.
For PostgreSQL, run `pnpm add pg` in the app. A TypeScript entry point importing `Pool` also needs `pnpm add -D @types/pg`.

## Wire it

```ts
import { dbGuardStore, migrate, openDb, testDb } from './kit/index.js'

const db = await openDb(`file:${join(env.STATE_DIR, 'state.sqlite')}`)   // a path, ':memory:', or an open DatabaseSync
await migrate(db, 'notes', NOTES_MIGRATIONS)                             // each feature brings its own steps
const rows = await db.select().from(notes).where(eq(notes.id, id))       // in repo.ts only
const app = createAgentApi({ …, guards: { store: await dbGuardStore(db) } })

const db = await openDb(drizzle(createClient({ url, authToken })))       // Turso: any async Drizzle SQLite database
const db = await openDb(drizzle(env.DB))                                 // Cloudflare D1 (drizzle-orm/d1), in worker.ts
const db = await testDb()                                               // tests: empty, in memory
```

### PostgreSQL on Node

```ts
import { closeDb, openDb } from './kit/index.js'

const db = await openDb(databaseUrl)
const app = await createApp({ db, env, address: 'socket' })
// Once the server has stopped accepting work and its last request has finished:
await closeDb(db)
```

### PostgreSQL on Workers

Open the pool inside each invocation. Hyperdrive manages connections to the origin database.
Use a Hyperdrive binding with caching disabled for mutable state, including OAuth and access checks.

```ts
import { Pool } from 'pg'
import { openDb } from './kit/index.js'

// Inside worker.ts fetch(request, env, ctx)
const pool = new Pool({ connectionString: env.HYPERDRIVE.connectionString, max: 1 })
const db = await openDb({ postgres: pool })
const app = await createApp({ db, env, address: { header: 'cf-connecting-ip' } })
return app.fetch(request, env, ctx)
```

Workers release request-scoped connections after the invocation. Never cache the pool or the app holding it across requests.
See [Hyperdrive connection lifetimes](https://developers.cloudflare.com/hyperdrive/concepts/connection-lifecycle/).

### Migrations

For D1, run `pnpm migrations` and commit the new files. Run `wrangler d1 migrations apply DB --remote` before deploying the Worker.
The generator keeps SQLite steps in order. When a PostgreSQL statement differs, pair the steps explicitly.

```ts
const steps = migrationSteps(['create table counters (n integer)'], ['create table counters (n bigint)'])
await migrate(db, 'counters', steps)
```

## Options

| Option | Type | Default | What it does |
|---|---|---|---|
| `openDb(source)` | `DbSource` | required | A path or `file:` URL opens SQLite with WAL, normal sync and a 250 ms busy timeout. A power loss can lose recent commits. For a live backup use `vacuum into`. A PostgreSQL URL opens a Node pool. |
| `migrate(db, feature, steps)` | `Db`, string, string[] | required | the feature's name in `kit_migrations`, and its SQL steps in order |

## Exports

| Export | What |
|---|---|
| `openDb(source)` | Accepts a SQLite path, `file:` URL, `:memory:`, `DatabaseSync`, Drizzle SQLite handle, `postgres:` or `postgresql:` URL, or `{ postgres: pool }`. |
| `closeDb(db)` | Ends the PostgreSQL pool opened from a URL. An app that supplies a pool owns its lifetime. |
| `isPostgres(db)` | Identifies PostgreSQL, including inside a transaction. |
| `migrationSteps(sqlite, postgres)` | Pairs migration steps by number. Pass a plain array to `migrate` for portable SQL. |
| `serializedWrite(db, name, write)` | Runs one write under a named transaction lock on PostgreSQL. SQLite serializes the single statement itself. |
| `migrate(db, feature, steps)` | applies the steps not yet applied, in order, each in a transaction, recorded in `kit_migrations (feature, step)`; on D1 (which refuses `begin`) each step and its record go as one atomic batch. The records are read once per `Db` (one batch on D1) and kept for the isolate's life, so a start with every feature applied costs one round trip, and a later call for a feature with nothing behind none. A step another isolate or caller recorded meanwhile fails here, is read again and skipped |
| `dbGuardStore(db)` | Shares rate windows and Idempotency-Key answers across instances in `kit_guards`. Pass it to `createAgentApi({ guards: { store } })` and every `rateLimit`. |
| `testDb()` | Node: an empty in-memory database; workerd: the test Worker's `DB` binding (storage is kept apart per test file, not per test) |
| `Db` | the type every repo takes |

| File | What |
|---|---|
| `index.ts` | `openDb`, `migrate`, `testDb`, `Db`; `nodeSqlite(sqlite)`, the Drizzle database `openDb` makes from a `DatabaseSync` |
| `guards.ts` | `dbGuardStore`, its `kit_guards` table (`kitGuards`) and `GUARD_MIGRATIONS` |
| `postgres.ts` | `PostgresPool`, the pg adapter and connection lifetime |

## Flows

```mermaid
sequenceDiagram
  participant App
  participant migrate
  participant DB as SQLite / D1 / PostgreSQL
  App->>migrate: migrate(db, 'notes', steps)
  opt first call on this Db
    migrate->>DB: create table if not exists kit_migrations + select feature, step (one batch on D1)
  end
  loop each step not recorded, in order
    migrate->>DB: its statements and its record, in one transaction (a batch on D1)
    opt it failed
      migrate->>DB: read the records again: recorded by another isolate → go on, else throw
    end
  end
```

## Rules

- **Only a feature's `repo.ts` queries the database.** Handlers call the repo, never `db`. That keeps a move off SQLite to
  the repos, and SQLite-only SQL (FTS5, `json_each`) inside a repo function.
- **A migration step never changes once it has run anywhere.** A change is a new step at the end. Step 1 of a table
  that already exists is its exact `create table if not exists …`, so live data is adopted.
- One step may hold several statements separated by `;` (not triggers: give a trigger its own step).
- Raw `db.all(sql…)` returns arrays on node:sqlite and PostgreSQL and objects on D1. Prefer `db.select()` for a common shape.
- PostgreSQL uses Drizzle's PostgreSQL query builder and the kit's shared column encoders. Use portable SQL or select the dialect in the repo with `isPostgres(db)`.
- Read-only catalogs (a built store, JSON in memory) don't go through `db`; they stay behind their own store module.
- Decision record: `docs/decisions/0001-features-drizzle-scaffold.md`.
- Standard: `docs/STANDARD.md` §1

## Failure modes

| The caller sees | Why |
|---|---|
| `openDb` throws "… is not a file; open it with its Drizzle driver and pass the database in" | a URL such as `libsql://` was passed: open it with its own Drizzle driver and pass the database |
| `testDb` throws "the Workers test project has no D1 binding named DB" | inside workerd with no `DB` binding in the test project's wrangler config |
| `migrate` throws, and the step is not recorded | a statement in the step failed; its transaction (or D1 batch) rolled back, so the next run tries it again |
| a repo reads `undefined` from a raw query on D1 | it read a raw `db.all(sql…)` row as an array (node:sqlite's shape); D1 answers objects |

## Limits

- Use one Node process per SQLite file. The busy wait blocks its event loop. Supplying your own `DatabaseSync` preserves your busy timeout.
- Use PostgreSQL, Turso or D1 for shared state. Changing the database URL does not move your data.
- `dbGuardStore` checks the expiry index once a minute on activity. Each pass removes at most 256 rows. After a full batch the next pass is eligible in one second.
- The PostgreSQL adapter rejects 64-bit integers outside JavaScript's safe integer range.

## Tests

- `testDb()` in the app's tests: an empty in-memory database on Node, the `DB` binding inside workerd.
- With `PG_TEST_URL` pointing at a disposable PostgreSQL service, run `pnpm test test/postgres.test.ts test/workers/postgres.test.ts` for store contracts and local Hyperdrive.
- `test/db.test.ts` (an older state file adopted, every source opened), `test/workers/smoke.test.ts` (D1 migrations and
  `testDb`), `test/guard-store-contract.ts` (the guard stores, memory and database; `kit_guards` from 1.30.0 upgraded,
  on node:sqlite and in `test/workers/guard-upgrade.test.ts` on D1).

## Upgrading

What changed between kit versions, and what to do: [docs/upgrading.md#db](https://github.com/escalay/api-kit/blob/main/docs/upgrading.md#db).
