# Deploy a generated app

Start with `staging`. Run one workflow at a time from the app's protected default branch.
All three run `pnpm gate` before asking a reviewer to approve the selected environment.

| Workflow | What it publishes |
|---|---|
| `deploy.yml` | A Cloudflare Worker. Requires the Cloudflare or both runtime. |
| `image-release.yml` | A tested Node image at `ghcr.io/owner/repo:<environment>-<commit-sha>`. Your host still needs to pull and run it. |
| `app-release.yml` | A GitHub release with generated notes. Staging creates a prerelease tagged `vX.Y.Z-staging.<commit-sha>`. Production creates `vX.Y.Z`. |

## Protect both environments

1. Merge the workflows and your lockfile. Set the same `X.Y.Z` in `package.json` and the exported `VERSION` in
   `src/app.ts`. Choose a new version for each production release. The release workflow refuses to reuse a tag.
2. Run the first command below as a repository administrator. Replace `alice,bob` with one to six GitHub users
   who can read the repository. Review every proposed change, including the repository settings and rulesets.
   Run the other two commands once you're ready to apply them.

   ```sh
   pnpm exec kit repo check --deploy-reviewers alice,bob
   pnpm exec kit repo apply --deploy-reviewers alice,bob
   pnpm exec kit repo check --deploy-reviewers alice,bob
   ```

3. In **Settings → Environments**, inspect `staging` and `production`. Keep only the default branch, require
   reviewers, prevent self-review and turn off administrator bypass. The CLI creates missing environments and
   reports existing custom rules for review. GitHub requires one reviewer to approve. Check your plan's
   [support for required reviewers](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments#required-reviewers)
   before using these workflows in a private repository.
4. In each environment, add a variable named `DEPLOY_ENVIRONMENT` with its exact name, `staging` or `production`.
   Keep deployment settings and secrets scoped to that environment. After approval, the workflow checks the name,
   reviewer policy and protected branch tip. If another commit landed, start a new run.

## Configure a Worker

Give each environment a separate hostname, database and
[scoped Cloudflare API token](https://developers.cloudflare.com/workers/ci-cd/external-cicd/github-actions/).
Limit each token to the account and zone it needs. Grant Workers script and route access, D1 write access for
D1 migrations, and queue access only if your app creates queues. Staging appends `-staging` to the Worker name.
Production uses the name in `wrangler.jsonc`. Keep runtime secrets such as `API_KEYS` on the corresponding Worker.

| GitHub environment setting | Value |
|---|---|
| Secret `CLOUDFLARE_API_TOKEN` | The token for this deployment |
| Variable `CLOUDFLARE_ACCOUNT_ID` | The target account |
| Variable `PUBLIC_HOST` | A custom hostname such as `api-staging.example.com`, without a scheme or path |
| D1 variable `D1_DB_ID` | The ID of the database bound as `DB` |
| PostgreSQL variable `HYPERDRIVE_ID` | The Hyperdrive configuration with caching disabled |
| PostgreSQL secret `DATABASE_URL` | A direct connection to that same database, reachable by the runner with migration privileges |

Choose the database settings that match the starter. For PostgreSQL, `pnpm run migrations --apply-postgres`
applies the kit and feature migrations before Wrangler runs. The runner gives only that step the connection string.
Older apps need the matching `scripts/migrations.ts` before using this workflow.
For `--preset app --runtime both`, follow [portable deployments](portable.md) to verify and change the active origin.

For D1, `pnpm run deploy:env` applies pending migrations before deploying the Worker.
Map any extra bindings your app added in that step's environment.

## Run and verify

Pick one command. Replace `main` if your default branch differs. After the staging checks pass, repeat the same
command with `-f environment=production` for the reviewed commit.

```sh
gh workflow run deploy.yml --ref main -f environment=staging
gh workflow run image-release.yml --ref main -f environment=staging
gh workflow run app-release.yml --ref main -f environment=staging
```

Open the run in Actions. Check the commit before approving it, then inspect the result.

- **Worker.** The workflow retries `GET /api/health` until the host returns `status: ok` and the expected version.
  Check it yourself with `curl -fsS https://api-staging.example.com/api/health`. A failed smoke check can leave
  the new Worker serving traffic. Restore the last compatible version in Cloudflare if necessary.
  Database changes survive rollback, so keep migrations compatible with the previous version.
- **Image.** A read-only job builds from committed files and checks the container's health. A separate job loads
  that artifact, signs in to GHCR with the workflow token and verifies the pushed manifest. Check the image tag
  in the run summary. Grant the repository write access to the package if it already exists.
- **Release.** Check the tag and generated notes with `gh release view <tag>`. A release neither deploys a
  Worker nor updates an image.

## Reuse a workflow

Each file also accepts `workflow_call` with a string input named `environment` that defaults to `staging`.
Call it from a manually dispatched workflow in the same repository on the protected default branch.
Grant `actions: read` and `contents: read`. Add `packages: write` for images, or raise `contents` to `write`
for GitHub releases. The called job reads the selected environment's secrets directly.
