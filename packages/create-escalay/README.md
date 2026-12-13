# create-escalay

```bash
npm create escalay@latest my-api     # the `api` preset: an agent-ready API with one example feature
npm create escalay@latest my-api -- --runtime node --title "My API"
npm create escalay@<version> my-api  # an app on that kit: each release after 1.31.0 depends on its own kit, exactly
                                     # (1.31.0 and older take the newest 1.x kit)
npm create escalay@latest -- --help  # the options
npx skills add escalay/api-kit -y    # in the app: your coding agent's skills, api-kit-build (parts, a newer kit), api-kit-feature, api-kit-review, api-kit-cli, api-kit-skills
```

Use `--preset app --runtime both` for one browser app on Docker or Workers. After [setup](https://github.com/escalay/api-kit/blob/main/docs/portable.md),
switch with `pnpm run deploy:docker` or `pnpm run deploy:cloudflare`.

The default `--preset api` supports Node and Cloudflare Workers. Add `--runtime node` for a Docker API.
Use `--preset app` for a browser app served by a Worker. `selfhosted` is reserved.
See [ADR 0002](https://github.com/escalay/api-kit/blob/main/docs/decisions/0002-node-and-workers.md) for runtime limits.

To try every compatible part against the sample notes, run `pnpm exec kit add --wire --all`, then `pnpm gate`.
[Wiring by part](https://github.com/escalay/api-kit/blob/main/docs/PARTS.md#automatic-wiring) lists the individual commands.

In the app, `pnpm exec kit` runs the pinned version. `pnpm exec kit doctor --json` reports changes.
[Deployment setup](https://github.com/escalay/api-kit/blob/main/docs/deploying.md) covers manual releases.

Runs `init` from [`@escalay/kit`](https://github.com/escalay/api-kit) with the same arguments; its README lists them.
