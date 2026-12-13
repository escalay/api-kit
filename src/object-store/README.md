# object-store

Bounded private object reads and writes through R2 bindings, S3 or memory.

## Use it when

The same application needs private object storage on Workers and Node.

## Don't use it when

Store relational records in the database.

## Add it

```sh
npx @escalay/kit add object-store --install
```

## Wire it

`kit add object-store --wire` writes `src/bindings/object-store.ts`. Supply the settings at the runtime boundary.

```ts
import { r2Store, s3Store } from './kit/object-store/index.js'
const objects = env.MEDIA ? r2Store(env.MEDIA, env.OBJECT_PREFIX) : s3Store(config)
await objects.put('incoming/photo', bytes, 'image/jpeg')
```

## Options

| Option | Type | Default | What it does |
|---|---|---|---|
| prefix | string | empty | Isolate one app and environment |

## Exports

`index.ts` exports ObjectStore, objectKey, s3Store, r2Store, memoryObjects.

## Flows

```mermaid
flowchart LR
  App --> Binding --> Bucket
```

## Rules

Standard: `docs/STANDARD.md` §26

## Failure modes

| The caller sees | Why |
|---|---|
| RangeError | The stream exceeded the caller’s limit |

## Limits

Each read requires a byte ceiling. Writes take a byte array. Keep buckets private and manage retention per app.

## Tests

Run `pnpm test` in the kit. See test/portable.test.ts.

## Upgrading

See [docs/upgrading.md#object-store](../../docs/upgrading.md#object-store).
