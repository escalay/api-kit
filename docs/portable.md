# Moving a browser app between Docker and Workers

Use one public origin, one PostgreSQL database and one private object store. The browser build, review links,
passkeys, OAuth keys and sessions stay with the app. A move changes the runtime that handles traffic and jobs.
There is no standby or automatic failover.

```sh
npm create escalay@latest studio -- --preset app --runtime both
cd studio
pnpm gate
```

Local Vite development uses D1. A deployment uses PostgreSQL. Moving an existing SQLite or D1 dataset requires an
app-specific migration before the first deployment.

## Set up once

1. Set `DATABASE_URL` to a direct PostgreSQL connection string for a dedicated database. The migration role must be
   able to create tables and the pg-boss schema. The same address feeds Hyperdrive, with caching disabled.
   A private database needs a [TCP VPC service](https://developers.cloudflare.com/hyperdrive/configuration/connect-to-private-database-vpc/)
   and `VPC_SERVICE_ID`. For an existing configuration supply `HYPERDRIVE_ID`. The deploy checks its origin and caching.
   For a local database, supply `POSTGRES_PASSWORD`, a loopback URL on port 5440 and a `COMPOSE_DATABASE_URL` pointing
   to `postgres:5432` inside the stack. Start it with `docker compose --profile database up -d postgres`.
2. Set `PUBLIC_ORIGIN`, `DOCKER_ORIGIN` and `CLOUDFLARE_ORIGIN` to the canonical site and the two service origins.
   Point the public site at a trusted reverse proxy. Keep its credentials off clients. Supply an executable
   `ROUTE_HOOK` that accepts the target and destination origin and returns success once the route is live.
   Alternatively run `node router/server.mjs` behind TLS on a separate host with both origin settings,
   a persistent writable `ROUTER_STATE` file path, and `ROUTER_TOKEN_HASH`, the SHA-256 hex digest of a random
   32-byte token. Give only the deploy command the original `ROUTER_TOKEN`. Use a dedicated hostname, restrict
   direct origin access to the proxy and preserve the site origin. The sample router forwards HTTP only.
3. Set `CLOUDFLARE_ACCOUNT_ID`, a scoped `CLOUDFLARE_API_TOKEN`, `WORKER_NAME` and `QUEUE_NAME` for one environment.
   Use a dedicated workers.dev origin. Keep the same signing, session and sharing secrets in both deployments.
   Docker reads them from the deployment environment. Pass the path to a private JSON file in `WORKER_SECRETS_FILE`
   to bind them with Wrangler, or provision the Worker secrets first. Keep database and S3 credentials out of this
   file. Wrangler retains previously set secrets that are omitted.
4. For private media, use the same `S3_BUCKET` and optional `OBJECT_PREFIX` on both targets and in Forgery.
   Docker and Forgery need `S3_ENDPOINT`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` and optionally `S3_REGION`.
   Workers use a native R2 binding. Set `FORGERY_URL` and a dedicated `FORGERY_TOKEN` of at least 32 characters.
   [Forgery](https://github.com/escalay/forgery) runs separately. The optional Compose media profile starts it
   locally. Workers require an authenticated HTTPS endpoint that stays available when the Docker app stops.
5. Set `REVISION` to the release identifier or let it default to the Git commit. Use additive database migrations.
   Keep the previous image, source revision and Worker version. Use a unique Compose project per app and stage.
   For a remote orchestrator set `DEPLOY_HOOK` to an executable that handles `prepare <target>` including migrations,
   and `stop <target>`. The supplied implementation uses Compose and Wrangler.

## Switch and roll back

```sh
pnpm run deploy:docker
node ops/probe.mjs docker
pnpm run deploy:cloudflare
node ops/probe.mjs cloudflare
```

The deploy takes a PostgreSQL lock, prepares the destination and checks its revision and database identity.
The source then stops accepting jobs and cron ticks. Running, delayed, retried and unconfirmed work must finish.
Use `env.services.jobs` from a feature when configured. Extend `Task` and the handler in `src/background.ts`
together. Give every external effect the delivery ID as its idempotency key. A request that encounters `Paused`
should tell its caller to retry. Keep an outbox for writes that must enqueue work after commit.

A successful move checks the public origin before activating the destination and stopping the old app and runner.
Leaving Workers disables its workers.dev route and schedules. The Worker version stays available. A same-target
deploy updates the active app in place. Use backward-compatible changes while old requests finish.

The default drain deadline is five minutes. Set `DRAIN_TIMEOUT_MS` to change it. A timeout resumes the source and
leaves traffic there. Reconcile any missing delivery against the provider and business records before retrying.
A permanent failure or an uncertain send blocks the move. Never clear a pending record on a timer.
Missed cron ticks during a move are skipped. A failed public check restores the old route. If that check also fails,
keep admission closed and verify the actual route before releasing the matching fence in `kit_runtime`.
A stop failure leaves the verified destination active. Retry the old provider's stop operation separately.
For manual rollback run the previous release's deploy command for its target against the same settings. Drain again.
Database rollbacks require a separate migration or backup plan.

## Monitor

Set `OTEL_EXPORTER_OTLP_ENDPOINT` to the collector base URL and optionally `OTEL_AUTHORIZATION` to its authorization
header. Use an authenticated HTTPS receiver from Workers. `docker compose --profile monitoring up -d collector`
starts the local example on 4318 and exposes Prometheus data on loopback port 9464. Scrape it from Prometheus,
then import `ops/grafana.json` in Grafana. The example uses debug exporters for traces and logs. Connect them
to the existing OTLP backend before relying on retention. Metrics include service, runtime, operation, outcome, duration
and job backlog. Product usage has its own opt-in settings.

From a separate host, monitor `/_kit/health` and `/app/` with the existing uptime service. Check the browser
entry, runtime and revision with `node ops/probe.mjs`. Alert on missing samples, a rising error ratio, increasing
lag or any unconfirmed dispatch. A failed exporter must leave application responses intact.
