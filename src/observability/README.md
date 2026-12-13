# observability

A shared observer for bounded operation names, metrics, traces and logs over OTLP/HTTP.

## Use it when

The same application needs operational monitoring on Workers and Node.

## Don't use it when

For anonymous product usage, use telemetry.

## Add it

```sh
npx @escalay/kit add observability --install
```

## Wire it

`kit add observability --wire` writes `src/bindings/observability.ts`. Supply the settings at the runtime boundary.

```ts
import { observe, otlp } from './kit/observability/index.js'
const sink = otlp({ service: 'desk', runtime: 'docker', endpoint })
await observe(sink, 'pdf', render)
```

## Options

| Option | Type | Default | What it does |
|---|---|---|---|
| authorization | string | absent | Collector authorization header |

## Exports

`index.ts` exports Observer, Observation, Operation, observe, otlp.

## Flows

```mermaid
flowchart LR
  App --> Binding --> Collector
```

## Rules

Standard: `docs/STANDARD.md` §26

## Failure modes

| The caller sees | Why |
|---|---|
| Missing measurements | The collector rejected a batch or timed out |

## Limits

Use waitUntil on Workers. Export only fixed operation names and status. Configure a separate uptime monitor. Product events belong to telemetry.

## Tests

Run `pnpm test` in the kit. See test/portable.test.ts.

## Upgrading

See [docs/upgrading.md#observability](../../docs/upgrading.md#observability).
