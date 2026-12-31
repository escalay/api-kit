# __title__

An agent-ready HTTP API built on [api-kit](https://github.com/escalay/api-kit) (the standard: its
`docs/STANDARD.md`). Every route is documented OpenAPI, every answer HAL, every error problem+json, and every route
an MCP tool.

## Commands

- Use `pnpm run deploy:docker` or `pnpm run deploy:cloudflare` after [setup](PORTABLE.md). Keep the public origin and the database stable and drain before switching. <!-- runtime:portable -->

`pnpm install`, `pnpm test`, `pnpm typecheck`, `pnpm lint` (oxlint), `pnpm format` (oxfmt). Run `pnpm guide` after editing `guide/`. After editing `brand/`, run `pnpm exec kit brand` (requires `pnpm add -D @resvg/resvg-js`). The OG card and monogram use this machine's sans-serif font.

- `pnpm dev`: the API on Node at http://localhost:4400 (`/docs`, `/llms.txt`, `/mcp`) <!-- runtime:node -->
- Set `DATABASE_URL` to a PostgreSQL connection string before starting Node. SQLite remains available for isolated tests. <!-- runtime:node --> <!-- runtime:postgres -->
- `pnpm __worker_dev__`: the Worker locally over a local D1 (`/docs`, `/llms.txt`, `/mcp`) <!-- preset:api --> <!-- runtime:workers -->
- `pnpm dev`: Vite runs both sides at http://localhost:5173, the browser app at `/app/` with hot reload and the Worker over a local D1 for everything else (`/docs`, `/llms.txt`, `/mcp`); `pnpm build` then `pnpm preview` serves the built result <!-- preset:app -->
- `pnpm migrations` after adding a migration step; `pnpm run deploy` (not `pnpm deploy`, which is pnpm's own command): guide, migrations, `wrangler d1 migrations apply`, `wrangler deploy` <!-- preset:api --> <!-- runtime:workers --> <!-- runtime:sqlite -->
- `pnpm migrations` after adding a migration step; `pnpm run deploy` (not `pnpm deploy`, which is pnpm's own command): guide, migrations, `vite build`, `wrangler d1 migrations apply`, `wrangler deploy` <!-- preset:app --> <!-- runtime:sqlite -->
- `pnpm run deploy:env`: the same for a real deployment whose settings live outside the repository: `CLOUDFLARE_ACCOUNT_ID`, `D1_<BINDING>_ID`, every `vars` entry left `""` in `wrangler.jsonc`, optional `PUBLIC_HOST`, from the environment (a secret store's `run`). It writes the git-ignored `wrangler.deploy.jsonc`, makes missing queues and deploys. A repository that may go public keeps no account id or real domain: deploy it this way <!-- runtime:workers --> <!-- runtime:sqlite -->
- Before a PostgreSQL deployment, run `pnpm run migrations --apply-postgres` with `DATABASE_URL` pointing to the database behind Hyperdrive. Set `CLOUDFLARE_ACCOUNT_ID` and `HYPERDRIVE_ID`, then run `pnpm run deploy:env`. Keep caching off on the Hyperdrive binding. `pnpm run deploy` uses the same script. Local Worker development and tests use D1. <!-- runtime:workers --> <!-- runtime:postgres -->
- `npx skills add escalay/api-kit -y` (`-y`, or the installer stops to ask): the kit's skills for your coding agent: `api-kit-build` (parts, who may see what, a newer kit), `api-kit-feature` (a feature, its switch), `api-kit-review` (is it ready for agents), `api-kit-cli` (the command line, every `kit` command), `api-kit-skills` (this product's own skills). It skips `api-kit-part` (for the kit's own repository) and `npm-release` (for a repository that publishes to npm: `npx skills add escalay/api-kit --skill npm-release -y` adds it)

Run `pnpm exec kit list` for each part's wiring command. `pnpm exec kit add <part> --wire` adds its prerequisites.
To test every compatible part, use `pnpm exec kit add --wire --all`, then `pnpm gate`. Override the notes sample with
`--items` for search and boards, `--spaces` for sharing and `--skills` for A2A. Approve webhook destinations in the app.

A new feature: `pnpm exec kit feature <plural-name> --fields "name:string minutes:int tags:string[] notes:text?"`
(its own fields in every file, `status:enum(to-read|done)` for fixed values; `kit feature --help` lists the types, `--singular`, `--no-remove` and `--under <parent>` for one inside another), then fill in what is its own. Removing one (the
`notes` sample): `pnpm exec kit feature --remove notes` (its folder, its lines in `src/features/index.ts` and
`catalog.ts`), then on Workers `pnpm migrations` (it removes the feature's files). A PATCH schema never takes `.default()`: it would overwrite what a PATCH leaves out.

## Customer-owned data

For customer accounts follow the `api-kit-accounts` skill. Wire `accounts` or `accounts-ui` and generate new features with
`pnpm exec kit feature recipes --per-workspace`. Review the generated playbook, privacy list and two-user tests.
Existing features need a reviewed data migration. Run `pnpm guide` and regenerate SDK types when installed, then run the gate.

## Try it

Every route but discovery wants a key. `pnpm exec kit key` prints one and its `API_KEYS=` line (the app keeps only
the hash). Keep both from one run: each run makes a new pair, and a key with another run's line is a 401.

- Node: `API_KEYS=dev:<hash> pnpm dev`, at http://localhost:4400 <!-- runtime:node -->
- Workers: the line in `.dev.vars` (copy `.dev.vars.example`), then `pnpm __worker_dev__`, at http://localhost:8787 <!-- preset:api --> <!-- runtime:workers -->
- The line in `.dev.vars` (copy `.dev.vars.example`), then `pnpm dev`, at http://localhost:5173 <!-- preset:app -->

Start it with `pnpm dev`, never `tsx src/server.ts` alone, which reads no `.env`. Stop it with Ctrl-C, or `kill -- -<its process group>`: `tsx watch` runs the server as a child, which killing the watcher's pid alone leaves listening. <!-- runtime:node -->

Each setting, `OAUTH_SIGNING_KEY` (without it OAuth is off, and the app says so) and a wired part's own (`kit add … --wire`), is listed with how to make its value in:

- `.env.example`, which `pnpm dev` reads as `.env` <!-- runtime:node -->
- `.dev.vars.example`, which `wrangler dev` reads as `.dev.vars` <!-- runtime:workers -->

`pnpm exec kit env --write` makes those files, a value for each and a key it prints once (in place of `kit key`),
then start the app as above. It never overwrites one: `kit env` prints the lines instead.

```bash
KEY=dev_…   # the key it printed
BASE=http://localhost:4400 # runtime:node
BASE=http://localhost:8787 # preset:api # runtime:cloudflare
BASE=http://localhost:5173 # preset:app
curl -H "authorization: Bearer $KEY" "$BASE/api/notes?limit=5"
# MCP is stateless (no initialize, no session): the protocol version and the method go in headers and in the body's _meta
curl "$BASE/mcp" -H "authorization: Bearer $KEY" -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' -H 'mcp-protocol-version: 2026-07-28' -H 'mcp-method: tools/call' -H 'mcp-name: list_notes' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_notes","arguments":{"limit":5},"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}}}'
```

`tools/list` takes the same headers with `mcp-method: tools/list` and no `mcp-name`. `kit feature` and `feature --remove` keep these calls on the
first feature in `src/features/index.ts`.

## How changes ship

- `pnpm gate` runs `pnpm check` (types, lint, format) and `pnpm test`. <!-- runtime:node-only -->
- `pnpm gate` runs `pnpm check` (types, lint, format, `migrations/`) and `pnpm test`. <!-- preset:api --> <!-- runtime:workers -->
- `pnpm gate` runs `pnpm check` (types, lint, format, `migrations/` and the build) and `pnpm test`. <!-- preset:app -->
  `git push` runs it first (`.githooks/pre-push`; `--no-verify` skips it once). When it fails: `pnpm format`,
  `pnpm migrations` (Workers), then the error it names.
- A change goes in through a pull request whose title is a Conventional Commit (`feat: add notes`,
  `fix(notes): keep the order`): CI checks it, and the pull request is squash-merged, so the title is the commit on
  `main`. Merge only when every check is green. `pnpm exec kit repo apply` sets the repository up that way once
  it is on GitHub (merges, auto-merge, a read-only Actions token, security alerts, the rules for `main`), and
  `kit repo check` reports what drifted.
- Dependabot groups routine updates monthly after a week on the registry. Security fixes arrive immediately.
  The kit gets its own pull request. CI tries the pinned CLI on a disposable checkout and uploads a `kit-update`
  patch for review. It cannot push. Check out the branch and run `pnpm install --frozen-lockfile`,
  `pnpm run kit:doctor` and `pnpm exec kit diff --patch` before updating. Review any local edits first.
  Run `pnpm run kit:update` to read the notes and update the copy. Follow any instructions for dependencies
  and migrations, then run `pnpm gate`. Commit the reviewed files with `src/kit/kit.json` on the same branch.
- [Set up deployments](https://github.com/escalay/api-kit/blob/main/docs/deploying.md) before publishing from Actions.
  Check staging and production with `pnpm exec kit repo check --deploy-reviewers alice,bob` using real collaborator names.
  Review the plan before applying it. Another reviewer approves each deployment on the protected default branch.
- For a manual Worker deployment, use `pnpm run deploy:env` after the merge. <!-- runtime:workers -->
- Anyone else deploys it with the README's Deploy to Cloudflare button (public repository only): `pnpm exec kit button --check` must pass, so keep ids and the account out of `wrangler.jsonc` and give every setting the form asks for a description under `cloudflare.bindings` in `package.json`; `--smoke` proves it on a real account. <!-- runtime:workers --> <!-- runtime:sqlite -->
- CI's actions are pinned to commit SHAs with the version in a comment; Dependabot moves them. A new action is pinned
  the same way, and the `workflows / lint` check (actionlint, zizmor) must stay green. `workflows`, `secrets` and
  `title` call escalay/.github's shared workflows, pinned the same way.
- Once the repository is public, CodeQL (`codeql.yml`), OpenSSF Scorecard (`scorecard.yml`) and CI's `dependencies`
  job (dependency review) run too; while it is private they are skipped, since GitHub's free plan offers them on public
  repositories only. None is a required check. Findings are under Security › Code scanning; fix a CodeQL alert like a
  failing test. `scorecard.yml` publishes its results, so keep its job to the steps it has: no `run` steps or env.

## Layout

| Path | What |
|---|---|
| `src/server.ts` | Node: env → `openDb` → `createApp` → listen | <!-- runtime:node -->
| `src/worker.ts`, `wrangler.jsonc` | Workers: the D1 binding → `openDb(drizzle(env.DB))` → the same `createApp`; bindings and secrets | <!-- runtime:workers --> <!-- runtime:sqlite -->
| `src/worker.ts`, `wrangler.jsonc` | D1 for local development and tests, a request-scoped PostgreSQL pool through Hyperdrive when deployed. | <!-- runtime:workers --> <!-- runtime:postgres -->
| `src/guide.gen.ts` | `guide/` as a module (`pnpm guide`), served the same on both runtimes; a test fails when it is older than `guide/` |
| `migrations/`, `scripts/migrations.ts` | Workers: one D1 migration file per kit and feature step, written by `pnpm migrations`, applied at deploy | <!-- runtime:workers --> <!-- runtime:sqlite -->
| `migrations/`, `scripts/migrations.ts` | `pnpm migrations` keeps local D1 files current. PostgreSQL applies its own steps with `migrate` at startup. | <!-- runtime:workers --> <!-- runtime:postgres -->
| `src/app.ts` | the wiring only: auth and OAuth, every feature, the guide, MCP |
| `web/`, `index.html`, `vite.config.ts` | the browser app, served under `/app`: `main.tsx` (entry), `router.tsx`, `routes/` (one file per page, TanStack Router; `routeTree.gen.ts` is written by Vite), `styles.css` (Tailwind), tests beside the code as `*.test.tsx`. Checked by `tsconfig.web.json` | <!-- preset:app -->
| `src/features/index.ts` | `FEATURES`, the one list of features, and the `Feature` shape |
| `src/features/<name>/` | one feature: `schema.ts` (tables + migration steps) · `repo.ts` (the only queries) · `routes.ts` (OpenAPI contracts) · `handlers.ts` (request → repo → HAL) · `tools.ts` (MCP tools) · `index.ts` (register, tools, sample tool arguments) · `<name>.test.ts` |
| `src/kit/` | The app owns the copy. Read each part's README. `kit.json` tracks versions, files and generated configuration. Run `pnpm exec kit upgrading`, `doctor --json` and `diff --patch` before `update`. Check `update --help` for support before using new flags. `update --merge` previews a patch on stdout. Resolve conflicts there, then `update --merge --apply <patch>`. Use `update --scaffold` separately for untouched CI, hook and Dockerfile. |
| `guide/` | the agent guide: templates whose `{{api.endpoints}}` and `{{mcp.tools}}` are generated from the code |
| `brand/` | the brand: `brand.ts` (name, title, a description of at most 100 characters, the accent) and `icon.svg` (add `icon-dark.svg` for dark backgrounds); MCP, the Server Card, the docs, the A2A card, the guide's `{{brand.*}}` and the favicon all read it |
| `src/brand.gen.ts` | `brand/` rendered (`pnpm exec kit brand`): the favicon, PNG icons and OG card as base64, committed so nothing renders at runtime; the SVG alone until the first render. `pnpm exec kit doctor` says when it is stale |
| `guide/skills/__name__/` | the skill this product ships to the agents that use it: `SKILL.md` routes, `references/<job>.md` is one playbook per job. Served at `/skills/*`, offered over MCP as skills and prompts, and installed with `npx skills add <this deployment's address> -y` or from the repository |
| `.agents/skills/` | skills for developing this repository (`.claude/skills` links here). Never served, and marked `metadata.internal: true` so installing from the repository does not offer them |
| `skills.sh.json` | tells `npx skills add <this repository> -y` that the product's skill is in `guide/skills/` |
| `test/api.test.ts` | every route linted, every MCP tool run (`toolsRun`), every guide placeholder filled and every route the guide names real (`guideRoutes`) |
| `test/examples.test.ts` | every operation sent as `/docs` shows it answers 2xx with an answer that fits its schema (`examplesRun`, ids from the features' samples), and every body and answer has an example that fits (`examplesCheck`). A new route writes its request and answer examples |
| `container/entrypoint.sh` | the env allowlist: the API sees only the variables it reads (`test/env.test.ts` keeps it equal to `Env`) | <!-- runtime:node -->

## Rules

- A feature, `src/app.ts` and the browser app never name Cloudflare (`cloudflare:*`, `drizzle-orm/d1`, a provider file under `src/bindings/`): they take what they need from the context `createApp` is given, or from a type in `src/bindings/`, so only `src/worker.ts` and `src/bindings/` know the provider. `pnpm lint` fails on such an import. <!-- runtime:workers -->
- Only a feature's `repo.ts` queries the database; handlers call the repo. That keeps a move off SQLite to one file
  per feature (`openDb` takes any Drizzle SQLite database: Turso via `drizzle-orm/libsql`, D1 via `drizzle(env.DB)`).
- A migration step never changes once it has run anywhere; a change is a new step at the end of the list.
- On Workers, run `pnpm migrations` after adding a step (it refuses to rewrite a shipped one). On a fresh local D1, `wrangler d1 migrations apply DB --local` before the first `wrangler dev`: files replayed over steps `migrate()` already ran must be idempotent. <!-- runtime:workers -->
- Nothing runs at global scope that Workers refuse there (random values, I/O, timers): do it in `createApp` or a handler. <!-- runtime:workers -->
- A new secret: `wrangler secret put <NAME>`, and locally `.dev.vars` (copy `.dev.vars.example`). <!-- runtime:workers -->
- A new env var the API reads goes into `Env` in `src/app.ts` and `container/entrypoint.sh` (`${NAME:+NAME="$NAME"}`): `test/env.test.ts` and `kit doctor` fail until both have it. Locally it goes in `.env` (`.env.example` lists it). <!-- runtime:node -->
- The browser app owns `/app` and nothing else: `wrangler.jsonc` sends every other path to the Worker. It calls the API with same-origin `fetch` and holds no key. Import images and fonts from code (there is no `public/` folder), so they are built under `/app/assets/`. <!-- preset:app -->
- `src/kit/` and generated files are left out of `pnpm lint` and `pnpm format`: the kit's copy must stay as the kit wrote it for `doctor` and `update`. What `init` and `feature` write is in the kit's long-line style, so run `pnpm format` after either.
- The starter's text is the product's to replace: the product skill's description, `brand/brand.ts`'s description, and each feature's in `src/features/catalog.ts`. `pnpm exec kit doctor` fails while any is left.
- A product skill holds no `{{placeholder}}`: the copy in the repository is the copy people install. Run `pnpm guide` after editing one. The kit's `api-kit-skills` skill (`npx skills add escalay/api-kit -y`) is how to write them: from a test of what agents get wrong, never from the route list.
