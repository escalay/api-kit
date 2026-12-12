# Upgrade notes for a release

When a change needs app work, put one `Upgrade:` trailer per step at the end of the squash commit on `main`.
Leave a blank line before the trailers. Use the part's name from `kit list`, including the exact browser part.
Keep the trailers in the squash message even when the pull request has several commits.

```text
feat: change the search response

Upgrade: search-client: Read matches from response.items.
Upgrade: vector-search: **Fixed** the score filter. Check local changes to the search handler.
```

Use `**Fixed` or `**Security` when a local edit could hide a fix. `kit upgrading` calls out those files first.
For a longer migration with code samples, use the part's section in [the upgrade guide](../upgrading.md).
Keep each instruction in one place.

On the release pull request, after release-please bumps the version, run these commands from the repository root.

```sh
git fetch --tags origin
node scripts/upgrade-notes.mjs
node scripts/upgrade-notes.mjs --check
```

The script reads the previous tag from `CHANGELOG.md` and follows the branch's first-parent history from that tag.
It writes `docs/upgrades/<version>.md` when it finds trailers and updates the guide's `Unreleased` headings.
Review both paths and commit the changes on the release branch. Rerun the commands if release-please updates the PR.
The package ships these files, so an app can read its upgrade steps offline.
