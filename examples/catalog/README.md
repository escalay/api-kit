# Forma

Run the print catalog from the api-kit repository root.

```sh
docker compose up --build
```

Open [the collection](http://localhost:4400/app/). Use `CATALOG_PORT=4500 docker compose up --build` to change the host port. Stop the service with `docker compose stop`. The `catalog-data` volume keeps the SQLite database across restarts.

**Keep this preview local.** Anyone with access to the page can start a demo owner session. Compose publishes the port on loopback. The server generates fresh signing and invitation keys at startup, so reconnect clients and create new invitations after a restart. Use test data only.

## Try it

1. Search for `orange`, open the board selector and save a print with its bookmark. Reload the page and open **Board**. The gallery holds twelve prints. Text search uses their names, colors and motifs. A photo matches the ink closest to its average color.
2. Open **Sharing** to invite a collaborator to that board. Enter a label and keep the code until the other agent has joined. The invite works only on this machine.
3. In **Studio**, turn print search off, then return to the collection. Browse still works. Switch it back on to search again.
4. Create a read-only key in **Studio** and connect an MCP client to `http://localhost:4400/mcp`. Ask for orange prints. The same collection is available through [REST](http://localhost:4400/docs), [A2A](http://localhost:4400/.well-known/agent-card.json) and the [agent guide](http://localhost:4400/llms.txt).
5. Inspect the proof log and local usage report in **Studio**. A local receiver verifies the signature on each proof webhook. Embeddings, telemetry and deliveries need no external account.

## Test a kit change

```sh
pnpm --dir examples/catalog install --frozen-lockfile
pnpm --dir examples/catalog check
pnpm --dir examples/catalog start
```

`check` copies the parts selected by the repository's registry through `kit add`, checks for differences, builds the browser app, checks TypeScript and runs Vitest. Edit the source parts in the repository. The generated copies under `src/kit/` and `web/kit/` stay out of version control.

`test/scenarios.ts` compares the parts covered by the server and browser scenarios with the registry. The API tests use a software authenticator for setup and passkey login. They also connect a guest agent to a specific board and compare search results across all three protocols. The browser tests use the same routes in process.

Run `pnpm test:catalog` from the repository root for the container checks, including a restart with persisted data.
