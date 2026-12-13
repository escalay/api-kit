# processing

Authenticated image normalization and PDF rendering via a self-hosted Forgery service.

## Use it when

The same application needs media processing on Workers and Node.

## Don't use it when

For unmodified downloads, read the private object directly.

## Add it

```sh
npx @escalay/kit add processing --install
```

## Wire it

`kit add processing --wire` writes `src/bindings/processing.ts`. Supply the settings at the runtime boundary.

```ts
import { forgery } from './kit/processing/index.js'
const media = forgery({ url, token })
const photo = await media.image({ key: 'incoming/photo' })
```

## Options

| Option | Type | Default | What it does |
|---|---|---|---|
| timeoutMs | number | 60000 | Bound each rendering request |

## Exports

`index.ts` exports Processor, Sheet, forgery.

## Flows

```mermaid
flowchart LR
  App --> Binding --> Forgery
```

## Rules

Standard: `docs/STANDARD.md` §26

## Failure modes

| The caller sees | Why |
|---|---|
| HTTP 429 | The renderer is at capacity |

## Limits

Use one private prefix per app. Forgery v1 accepts up to 8 MiB per input image and 64 pages per document. Keep the token server-side.

## Tests

Run `pnpm test` in the kit. See test/portable.test.ts.

## Upgrading

See [docs/upgrading.md#processing](../../docs/upgrading.md#processing).
