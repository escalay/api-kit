# 0007 Users of the app are a caller of their own

Status: accepted (since v1.51.0).

An app can have users: strangers who sign up. They are not people on the owner's team, so they are a separate caller kind,
`user`, rather than a person with a small role. Every check written before them (`isAdmin`, a team role, a key's scopes)
refuses a kind it does not know, and users reach only the paths an app lists. A role inside `person` would have made every
older check a question of whether it was updated.

Every row a user makes belongs to a workspace, also when the app has one user in each. An app that shares later changes a
word in its settings and moves no data. The cost is one column and one condition in every query, which
`kit feature --per-workspace` writes and tests.

Better Auth signs people in, over the app's own tables, and only the endpoints an app needs are open. The kit keeps what
must be the same for every caller: its own OAuth server for AI apps and command lines, its keys, its rate limits and its
problems. Better Auth's organization, API-key, admin and MCP plugins would each have brought a second one.

Copies of data, deleting an account and the list of tables behind both read one list, `personalData`, so a table can't be
in one and missing from the other. Deletion is at once, with no grace period, and every shared workspace must first be
handed over or explicitly deleted, even for its sole owner. Account deletion can never remove a shared workspace.

New customer approvals start read-only. The customer selects a workspace and explicitly allows changes.
Renewal preserves the grant. The API remains the only OAuth issuer. Any future Agent Auth provider is an
optional part with a separate [acceptance plan](../accounts.md#optional-agent-auth-plan).

See [the part's README](../../src/accounts/README.md).
