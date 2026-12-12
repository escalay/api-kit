# 0005 How apps take kit changes

Status: proposed (since v1.46.1).

## Running the parts together

A reference app uses the same copied files a product receives. Forma serves a print catalog from Node with a browser app and SQLite. A local receiver handles deliveries. Search and usage reports need no outside account. The test suite checks the parts against the registry, compares the results from HTTP, MCP and A2A, and verifies that a saved board survives a restart. Parts with installation steps that other apps can reuse put them in the registry for `kit add --wire`.

## Upgrades belong to the app

An app can change any file it has copied. A single version number cannot identify the original bytes after a partial upgrade. The CLI keeps per-file baselines, reports differences with `doctor --json` and prepares a three-way merge in a patch. The app reviews that patch before applying it. A changed input invalidates the preview.

A separate command updates unchanged, tracked workflows, hooks and Dockerfiles. Project instructions and other customizations require review. The weekly CI check compares protocol revisions and reports failed lookups. A maintainer decides when to implement a change and checks the published standard against the code, tests, generated clients and guides.

## Storage and limits

PostgreSQL joins SQLite, libSQL and D1. A Node process can own its connection pool. A Worker uses Hyperdrive with a pool per request. The stores share behavior tests. An app opting into private boards maps callers to stable owner IDs after assigning its existing rows.

Replay storage needs a format that older readers understand. A large write can return its result once and keep a small 409 response for retries. A reserved cost bound lets vector builds run batches concurrently without spending the same allowance twice. Strict mode stops before dispatch if the bound is missing or unaffordable.
