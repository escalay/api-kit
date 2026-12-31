# audit

Who changed what in an app, when and from where: every successful change made through a documented route is recorded from its `operationId`, so a new feature is in the log with no code of its own, and whoever runs the app reads it at `GET /api/audit` or through an MCP tool.

## Use it when

- Someone will ask "who deleted this?" or "what did that agent change?".
- Users share data, or admins and agents act on users' accounts (the `accounts` part needs it).

## Don't use it when

- You want to tell other systems something happened: `events` and `webhooks` do, and `onEntry` feeds them.
- You want product analytics or errors: `telemetry` and `observability`.

## Add it

```bash
npx @escalay/kit add audit --wire
```

Needs `core`, `db`, `pagination` and `mcp` (for the tool). No settings.

## Wire it

`kit add audit --wire` writes this into an app made by `kit init`:

```ts
const audit = await createAudit(db)
const app = createAgentApi({ …, tags: [...tags, AUDIT_TAG] })
app.use('*', audit.writes(app))     // after createAgentApi, before the features
registerAudit(app, { audit })       // GET /api/audit, for admins
// MCP: tools: [...tools, ...auditTools()]   scheduled: await pruneAudit(app)
```

A route says more only when it has more to say:

```ts
audit.describe(c, { reason: body.reason, changed: ['status'] })
```

## Options

`createAudit(db, options)`:

| Option | Type | Default | What it does |
|---|---|---|---|
| `retainDays` | number | 365 | days an entry is kept; `prune()` drops older ones |
| `onEntry` | `(entry) => void` | none | hears every stored entry: an event, a webhook. A throw is logged and changes nothing |
| `onLost` | `(error, detail) => void` | logs an error | hears a change whose entry could not be stored (the change stands): alert on it |

`registerAudit(app, { audit, path, tag })`: `path` is `/api/audit`, `tag` is `Audit`.

## Exports

| File | What |
|---|---|
| `index.ts` | `createAudit` → `writes(app)`, `describe`, `omit`, `record`, `recordFirst`, `list`, `forgetUser`, `prune`; `actorOf`, `DELETED_USER` |
| `routes.ts` | `registerAudit`, `pruneAudit`, `AUDIT_TAG`; `auditPage`, `auditQuery`, `auditCard`, `AuditEntrySchema`, `AuditPageSchema` for a view of your own |
| `tools.ts` | `auditTools`: `list_audit`, in the `admin` toolset |
| `action.ts` | `actionOf`: `deleteNote` → `note.deleted` |
| `schema.ts` | `auditLog`, `AUDIT_MIGRATIONS` |

When the app wires both audit and events, each entry emits its action and audit ID to a private feed.
Use `audit.onEntry` to subscribe after registration. Do not copy user details into webhook payloads.

## Flows

```mermaid
sequenceDiagram
  participant C as Caller
  participant W as audit.writes
  participant R as Route
  participant D as Database
  C->>W: DELETE /api/notes/note_1
  W->>R: runs the route
  R->>D: deletes the note
  R-->>W: 204
  W->>D: note.deleted, by whom, from where
  W-->>C: 204
```

`recordFirst` turns the order round for a change that must never happen without its entry (deleting a user).

## Rules

- Skip reads except operator account views. Skip refused changes.
- An entry holds ids, the action and the names of changed fields, never their values: the log must not become a second copy of the data. A `reason` is what someone typed: never put personal data in one you write yourself.
- `describe` adds to a request's entry, `omit` leaves a request out; both take the Hono context.
- Someone's id becomes `deleted` when they go (`forgetUser`); what was done stays.
- A nested create records the new resource from its Location. Team email addresses become stable opaque identifiers. Filter by connected app with `?app=Notes`. Opening a user as an operator records `user.viewed`.
- `userTools` and `auditTools` are the owner's: never in `mountA2A`.

Standard: `docs/STANDARD.md` §28.

## Failure modes

| The caller sees | Why |
|---|---|
| 403 `forbidden` from `/api/audit` | the key or session lacks `admin` |
| an entry missing after a change | storing it failed: `onLost` heard it, and the log says `audit entry lost` |
| nothing for a route | it has no `operationId` (not made with `createRoute`), or it called `omit` |

## Limits

One insert per change, in the app's own database, on Node and Workers. A change and its entry are two statements
(D1 has no transaction over a request), so a crash between them loses the entry unless the route used `recordFirst`.
`list` is indexed by time, workspace and actor; past tens of millions of rows, shorten `retainDays`.

## Tests

`test/accounts-contract.ts` runs the log beside accounts on SQLite, PostgreSQL and D1: who, from where, one entry a change, none for a refusal, and what is left of someone who is gone.

## Upgrading

[docs/upgrading.md#audit](https://github.com/escalay/api-kit/blob/main/docs/upgrading.md#audit)
