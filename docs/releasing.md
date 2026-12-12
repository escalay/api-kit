# Releasing

How an npm package gets from a merged pull request to the registry with no manual step. The same setup works in
any pnpm repo: `npx shadcn add escalay/api-kit/npm-release` copies it (the workflow, the release-please files, the
check and this page).

## Supported kit versions

The latest stable release of `@escalay/kit` and `create-escalay` receives fixes and protocol updates.
Each generator installs the matching CLI as an exact development dependency. Apps own their copied files.
Older copies keep running on their own schedules. There are no separate maintenance branches or automatic backports.

1. Choose a target in a branch. Review the kit Dependabot PR or run `pnpm add -D -E @escalay/kit@<version>`.
2. Run `pnpm exec kit doctor --json` to compare the installed copy to that target. Read `pnpm exec kit upgrading` and review `pnpm exec kit diff --patch`.
3. Apply the [upgrade](https://github.com/escalay/api-kit/blob/main/docs/upgrading.md#taking-a-new-version).
   Commit the source, kit record, manifest and lockfile together after `pnpm gate`. Review starter configuration separately.

For an existing app, compare `node_modules/@escalay/kit/templates/app/github/` with `.github/`.
Copy the deployment workflows together if you want to enable them. Preserve your jobs and environment names.
`pnpm exec kit update --scaffold` adopts exact matches and leaves untracked customizations alone.
Review the new `ci.yml` and `dependabot.yml` together. In a monorepo, point their paths and working directory at the app.

## Upgrade notes in api-kit

For a breaking change or new wiring, include a trailer for each affected part at the end of the **squash commit**.
Keep one action per line, separated from the commit body by a blank line. For example, a migration could use the following trailer.

```text
Upgrade: db: Apply the new database migration before starting the Worker.
```

On the release branch, fetch the previous tag and run `pnpm upgrade:notes` after release-please updates the changelog.
Review the result in `docs/upgrades/<version>.md` and the finalized headings in `docs/upgrading.md`.
Commit those changes on the release branch, then run `pnpm upgrade:notes --check`. Repeat if the release branch changes.
Only the kit repository needs this step. The generic npm workflow also works in repositories without kit parts.

## How a change becomes a release

1. **A pull request with a Conventional Commit title.** CI checks the title, because it becomes the commit.
2. **Squash and merge.** The title is now one commit on `main`, and one line of the next release notes.
3. **The release pull request.** `release.yml` runs release-please on every push to `main`. It opens, and keeps
   current, one pull request titled `chore(main): release X.Y.Z`: the version bumps and `CHANGELOG.md`.
   `feat` raises the minor version, `fix` and `perf` the patch, a `!` after the type the major.
4. **Merge it when you want to release.** In api-kit, first check the upgrade notes above and wait for the release branch to pass CI.
5. **Publish.** The same workflow tags `vX.Y.Z`, drafts the GitHub release, then typechecks and tests the tagged
   commit, packs every public package, publishes each to npm, waits until npm serves them, runs
   `scripts/release-smoke.sh X.Y.Z` when the repo has one, attaches the tarballs and publishes the GitHub release.
6. **Check.** `pnpm release:check` on `main` says, one line each, whether anything is off.

## What the pipeline guarantees

- **No npm token exists.** npm trusts this repo's `release.yml` in the `npm` environment (OIDC); nothing to leak
  or rotate.
- **Provenance.** Every version carries a signed statement of the commit and workflow run that built it.
- **Tested twice.** The gate runs on the pull request and again on the exact commit that is published.
- **One version everywhere.** Every public package in the workspace is released together at the manifest's
  version; `workspace:` ranges are written as real versions in the tarballs.
- **A stranger can install it.** The job fails unless the registry serves each `name@version` (three answers in a
  row, since npm's CDN answers from many caches and one may lag), and, with a smoke script, unless a fresh install
  passes; the kit's own smoke script waits out a "No matching version" from a cache that is still behind.
- **The GitHub release shows only what shipped.** It stays a draft until npm has the packages, and carries the
  exact tarballs.

## One-time setup for a package repo

The repo uses pnpm, has `packageManager` in `package.json`, a `.node-version` whose npm is 11.5.1 or newer
(Node 24), `typecheck` and `test` scripts, and a `repository.url` in every published `package.json` that points
at the GitHub repo (provenance checks it).

1. Copy the setup: `npx shadcn add escalay/api-kit/npm-release`, then add
   `"release:check": "node scripts/release-check.mjs"` to the scripts.
2. **Publish the first version by hand** (`pnpm publish --access public`). A package must exist on npm before a
   trusted publisher can be added to it.
3. Write that version into `.release-please-manifest.json` (`{".": "1.0.0"}`). With more than one public
   package, list each other `package.json` under `extra-files` in `release-please-config.json`
   (`{"type": "json", "path": "packages/<name>/package.json", "jsonpath": "$.version"}`).
4. Trust the workflow, once per package (asks for your npm second factor):
   `npm trust github <package> --file release.yml --repo <owner>/<repo> --env npm --allow-publish`
5. On GitHub: an environment named `npm` (Settings → Environments; limit it to the `main` branch), and
   Settings → Actions → General → "Allow GitHub Actions to create and approve pull requests".
6. Branch rules for `main`: pull requests only, squash merging only with the pull request title as the commit
   message, and the CI checks required. A pull request opened by the workflow's own token does not start CI, so
   `release.yml` starts `ci.yml` on the release branch itself: give `ci.yml` a `workflow_dispatch:` trigger. GitHub
   does not count a dispatched run's checks for a pull request, so `ci.yml` ends with a job that, on a dispatch and
   once every other job passed, sets each check the rules for `main` require as a commit status: escalay/.github's
   `required-statuses.yml`, which reads the names from the rules at run time. Turn on auto-merge in the
   repository settings, then `gh pr merge --auto --squash <number>` publishes once it is set. Enable it as yourself, never
   from a workflow: a merge made with the workflow's token would not start `release.yml`.
7. `pnpm release:check` until every line is ✓.

The workflow file must stay named `release.yml`: the trusted publisher names it.

## Titles that read well as release notes

The title is read by someone deciding whether to upgrade. Say what changed for them, imperative and lowercase,
without the ticket, the file or the how.

| Good | Bad | Why |
|---|---|---|
| `feat: add cursor pages to boards` | `feat: boards changes` | says nothing |
| `fix: answer 404 for a board that was deleted` | `fix: bug in handlers.ts` | names a file, not a behaviour |
| `feat(cli)!: drop the --legacy flag` | `refactor: remove flag` | a breaking change hidden from the notes |
| `perf: embed a batch in one request` | `feat: performance` | wrong type, no content |
| `docs: explain how to rotate API keys` | `Update README.md` | not a Conventional Commit; CI refuses it |

`feat`, `fix`, `perf`, `docs` and `revert` appear in the notes (as New, Fixed, Faster, Documentation, Reverted).
`refactor`, `chore`, `test`, `build` and `ci` do not, and release nothing on their own.

## When a release fails

- **Run the failed jobs again** (Actions → the run → "Re-run failed jobs", not "all jobs": a full re-run finds
  no new release and skips publishing). The publish step skips every `name@version` npm already has.
- **The tag exists but the publish job never ran** (the release-please job failed after tagging). Re-running finds
  the tag and skips publishing, so publish that tag by hand: `gh workflow run release.yml -f tag=vX.Y.Z`. It checks
  out the tag, tests it and publishes it like a normal run.
- **A version can never be published twice**, even after unpublishing. If a published version is bad, fix it and
  release the next one; `npm deprecate <package>@<version> "<why>"` warns people off the bad one.
- **"npm still does not serve …" after 20 minutes.** npm can hold a new version back before serving it. The
  package was published; when `npm view <package>@<version>` answers, run the failed jobs again.
- **`npm publish` answers 404 or "OIDC".** The trusted publisher does not match: `npm trust list <package>` must
  show this repo, `release.yml` and the `npm` environment.
- **The smoke check fails.** The packages are public and broken for new installs. Fix forward with a `fix:` pull
  request and merge the next release pull request; the GitHub release of the bad version stays a draft.
- **No release pull request appears.** Only `feat`, `fix`, `perf` and breaking changes raise a version; check the
  repository setting from step 5.

## Checking a published package

```bash
npm view <package> dist.attestations     # the provenance statement's URL and type
npm audit signatures                     # in a project that installed it: signatures and attestations verify
```

On npmjs.com the version shows a "Built and signed on GitHub Actions" badge that links to the commit and the
workflow run. The same tarballs are attached to the GitHub release.
