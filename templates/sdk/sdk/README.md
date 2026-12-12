# __package__

A typed client for __Title__. Point it at a deployment. It needs only `fetch`, so it runs in Node 20+, Cloudflare
Workers, Deno, Bun and browsers, and it has no dependencies.

```ts
import { create__Pascal__ } from '__package__'

const __camel__ = create__Pascal__({ baseUrl: 'https://api.example.com', apiKey: process.env.API_KEY })
```

## Errors

Every failure is a `__Pascal__Error` with `status`, a stable `code` (`not_found`, `conflict`, `bad_request`,
`unauthorized`, …, or `network` when the API could not be reached) and a `detail` that says what to change.

Creates and changes carry an `Idempotency-Key`, and a request whose connection fails is retried once. When the first
try was done and its answer showed a secret once (a new key), the retry fails with `code` `shown_once`: its `detail`
says what was made, and the secret is never shown again.

## The `__bin__` command

The package's bin: every MCP tool of __Title__ as `__bin__ <noun> <verb>`, and the jobs in `cli/jobs/`. It talks to
the deployment's `/mcp` and needs Node 20.10 or later and nothing else.

```sh
npx __package__ auth login https://api.example.com    # in your browser; --device: a code to approve on any device
npx __package__                                       # the jobs, then every noun and its verbs
npx __package__ help agents                           # the rules agents follow: stdout, --json, exit codes
```

`__PREFIX___URL` and `__PREFIX___API_KEY` sign in without a browser (CI, agents). `cli/engine/` is the kit's
(`kit cli --update` takes a newer one); `cli/bin.ts`, `cli/jobs/` and `cli/commands.json` (written by
`pnpm sdk:types`) are this app's.

The CLI discovers the issuer through the deployment's protected-resource metadata. It binds sign-in and refresh to
that issuer and resource. It accepts HTTPS and local HTTP on loopback. Changing the issuer requires a new sign-in.

To supply a public client in `cli/bin.ts`, pass `clientId` to `createCli`. Use `{ issuer, id }` for a pre-registered
client or an HTTPS metadata document URL for servers that advertise support. Otherwise the CLI registers dynamically.
A native client document should list `http://127.0.0.1/callback` for browser login. Include
`urn:ietf:params:oauth:grant-type:device_code` in `grant_types` for device login.
