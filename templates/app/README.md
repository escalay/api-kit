# __title__

An agent-ready HTTP API built on [api-kit](https://github.com/escalay/api-kit): documented OpenAPI at `/docs`, an MCP
server at `/mcp`, and a guide for agents at `/llms.txt`.

<!-- deploy-button --> <!-- runtime:workers --> <!-- runtime:sqlite -->
`pnpm exec kit button --write` puts the Deploy to Cloudflare button here once the repository is on GitHub. <!-- runtime:workers --> <!-- runtime:sqlite -->
<!-- /deploy-button --> <!-- runtime:workers --> <!-- runtime:sqlite -->

## Start

Node requires a PostgreSQL connection string in `DATABASE_URL`. <!-- runtime:node --> <!-- runtime:postgres -->

```bash
pnpm install && pnpm test && pnpm dev
```

On Workers, `pnpm migrations` writes `migrations/` first, and again after a feature gains a migration step. <!-- runtime:workers -->

The local Worker uses D1. For PostgreSQL, run `pnpm run migrations --apply-postgres` with `DATABASE_URL` for the database behind Hyperdrive. Disable caching on that binding. Set `HYPERDRIVE_ID` and `CLOUDFLARE_ACCOUNT_ID`, then run `pnpm run deploy:env`. <!-- runtime:workers --> <!-- runtime:postgres -->

The starter accepts request bodies up to 12 MiB. It caps replay storage and MCP reads at 1 MiB per body.
Larger successful writes return a receipt on retry. Adjust these limits in `src/app.ts`.

Use `pnpm exec kit doctor --json` to compare the copied files with the exact CLI version in `devDependencies`.
Dependabot opens a separate pull request for the kit. Review the `kit-update` patch in CI, then check out that
branch and run `pnpm install --frozen-lockfile`, `pnpm run kit:update` and `pnpm gate`. Commit the reviewed files
and `src/kit/kit.json` together. CI keeps the check red until the branch includes those changes.

[Set up manual releases](https://github.com/escalay/api-kit/blob/main/docs/deploying.md) before publishing a Worker, image or GitHub release.
`AGENTS.md` has the commands, the layout and how changes ship.
