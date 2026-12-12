# __title__

An agent-ready HTTP API built on [api-kit](https://github.com/escalay/api-kit): documented OpenAPI at `/docs`, an MCP
server at `/mcp`, and a guide for agents at `/llms.txt`.

<!-- deploy-button --> <!-- runtime:workers --> <!-- runtime:sqlite -->
`npx @escalay/kit button --write` puts the Deploy to Cloudflare button here once the repository is on GitHub. <!-- runtime:workers --> <!-- runtime:sqlite -->
<!-- /deploy-button --> <!-- runtime:workers --> <!-- runtime:sqlite -->

## Start

Node requires a PostgreSQL connection string in `DATABASE_URL`. <!-- runtime:node --> <!-- runtime:postgres -->

```bash
pnpm install && pnpm test && pnpm dev
```

On Workers, `pnpm migrations` writes `migrations/` first, and again after a feature gains a migration step. <!-- runtime:workers -->

The local Worker uses D1. Deploy PostgreSQL through Hyperdrive with caching disabled. Set `HYPERDRIVE_ID` and `CLOUDFLARE_ACCOUNT_ID`, then run `pnpm run deploy:env`. <!-- runtime:workers --> <!-- runtime:postgres -->

The starter accepts request bodies up to 12 MiB. It caps replay storage and MCP reads at 1 MiB per body.
Larger successful writes return a receipt on retry. Adjust these limits in `src/app.ts`.

`AGENTS.md` has the commands, the layout and how changes ship.
