# Deploying

```bash
npm run deploy
```

This runs `cf deploy`, which compiles the Worker for size rather than for speed of building, and puts it on Cloudflare. Before the first time, log in with `npx cf auth login`,
also when you are logged in with Wrangler already. To see what it would upload, use `npm run deploy -- --dry-run`, which needs no login.

Everything about [versions](https://developers.cloudflare.com/workers/versions-and-deployments/), [modes](https://developers.cloudflare.com/cf/projects/#modes) such as `staging`,
and [domains](https://developers.cloudflare.com/workers/configuration/routing/) is the same as for other Workers. After a deployment, a Durable Object that is awake
can [go on with the version before](https://developers.cloudflare.com/durable-objects/deployments/durable-objects-code-updates/) for up to five minutes, so the
two versions have to get along.

## The two configuration files

[`cf`](https://developers.cloudflare.com/cf/) is Cloudflare's command line tool. It leaves the building to Wrangler, Cloudflare's older tool, so a project needs both packages.
`cloudflare.config.ts` describes the Worker, and `wrangler.config.ts` says how to build it.

`minify: true` in `wrangler.config.ts` takes about 15 KiB off the compressed Worker, all of it from the JavaScript of this library. `init` didn't write this line at first, so add
it when your project doesn't have it. The names of Blood's functions in the log stay the same. Only what V8 says about the library's own JavaScript gets shorter, such as
`r.prepare is not a function` for a binding that is no D1 database.

The pages about KV, queues and so on show lines for `cloudflare.config.ts`. They go inside `worker: { … }`. A Worker that uses several things has them all in one `env`, one
`exports` and one `triggers`, because a second `env` would replace the first.
[Cloudflare's reference](https://developers.cloudflare.com/cf/projects/cloudflare-config/) has all settings.

Cloudflare calls the format of `wrangler.config.ts` experimental. If a new version of Wrangler no longer understands the file, `cf` says so and deploys nothing. Then go back to the
version of Wrangler that you had. A Worker without [static files](requests.md#static-files) can also do without the file, when you build it yourself:

```bash
npx workers-blood build && npx cf deploy
```

With static files it can't, because the deployment would leave them out without a word.

**Don't run `npx wrangler deploy` in a project with a `cloudflare.config.ts`.** Wrangler alone doesn't read this file. It can take a folder such as `public` for a website, and
put that in place of the Worker. The command is for [projects with a `wrangler.jsonc`](existing-projects.md#a-project-with-wranglerjsonc).

A mistake in `cloudflare.config.ts` ends a `cf dev` that is running, and all it says then is `[object Object]`. Start it again to see what is wrong. It also ends when you save this
file while the program doesn't compile, and when the file names a Durable Object or a workflow that `main` doesn't define. So when you add one, begin with the program, and when you
remove one, with the configuration.

## Without an account

`npx cf deploy --temporary-account` puts a Worker on Cloudflare for an hour, without a login. `cf` makes a
[temporary account](https://developers.cloudflare.com/workers/platform/claim-deployments/) for it, and prints the address of the Worker, and a claim URL with
which you can keep the account. `--help` doesn't show this option.

- **With this, you accept Cloudflare's terms of service and its privacy policy.** In a terminal, `cf` asks first. In a script it doesn't.
- When the first command makes the account and then ends with `Authentication error [code: 10000]`, run it again. The account is only seconds old at that point.
- **The claim URL is a secret.** Whoever has it can take over the account with everything in it. Every command with `--temporary-account` prints it again, so keep the
  output to yourself.
- After 60 minutes, Cloudflare deletes the account, unless somebody has claimed it by then. Opening the URL isn't enough for that: sign in there, and go on to
  the end. Then run `npx cf auth login`, and deploy without `--temporary-account`.
- Until then, `--temporary-account` uses the same account again, also in other commands, such as `npx cf d1 list --temporary-account`.
- The account allows less than Cloudflare's free plan: ten Workers, ten queues, one D1 database and no schedules. KV, D1, queues, Durable Objects, workflows, static files,
  rate limits and Workers AI worked there. R2, tail Workers and the `addresses` of [mail](email.md#receiving-mail) didn't. With R2, the error only speaks of bindings that can't be
  inherited. With `addresses`, `cf` ends with an `Authentication error` too, but the Worker is there, and everything else works.
- The account has no access to its [logs](platform.md#logs) and [traces](platform.md#traces). `npx cf observability tail` ends at once, and doesn't say why.
- One event can send ten requests, to other servers, to other Workers and to the [cache](cache.md) together. The eleventh fails with
  `Too many subrequests by single Worker invocation`. KV, D1 and Durable Objects don't count.
- The free plan allows 100,000 requests a day, and a temporary account far fewer: in one, the Worker only answered `error code: 1027` after 1,400 of them, and in another
  after 3,700.

## Several Workers in one repository

The simplest way is a folder for each Worker, with all that `init` makes in it, and an `npm install` in each. Nothing has to change for that.

The workspaces of npm put the library into the `node_modules` at the root of the repository, and so do those of pnpm with `nodeLinker: hoisted` in
`pnpm-workspace.yaml`. Blood only reads what is next to `workspace.blood` or below it, so with them there has to be one at the root, and none next to the Workers:

```blood
Workspace {
    toolchain: "0.0.30"
    members: [
        "apps/api/src"
        "apps/web/src"
        "node_modules/workers-blood/pkg/workers"
    ]
}
```

No two packages of a workspace can have the same name, and `init` calls every one `app`. So give each Worker a name of its own, in `src/package.blood` and in the `namespace`
at the top of its files. In the `wrangler.config.ts` of a Worker in `apps`, `"../../workspace.blood"` takes the place of `"workspace.blood"`. A `.gitignore` with
`node_modules/` belongs at the root too.

The `package.json` of each Worker stays where it is, and lists `cf` and `wrangler`, because `cf` looks for them there. When a Worker is at the root itself, `cf` only runs there if
`"."` is among the `workspaces` in `package.json`, or among the `packages` in `pnpm-workspace.yaml`.

`blood test` runs the tests of all of them. `npm run dev` runs in the folder of a Worker, as always. For Workers that
[call each other](classes.md#methods-that-other-workers-call), run it in the folder of each, in a terminal of its own. They find each other by the `name` in their
configurations. The first one is at `http://localhost:8787`, and the next one at port 8788. Two things are different from Cloudflare then:

- When a method fails, its status gets lost on the way to the other Worker.
- Each Worker has data of its own, even when both use the same namespace or database. An instance of a workflow is with the Worker that started it, and the one that defines the
  workflow doesn't find it. `npx cf dev -- --persist-to ../api/.cloudflare/state` uses the data of `api`.

On Cloudflare, a Worker can't have a binding to one that isn't there yet. So the first time, deploy the one that is called before the one that calls it. When they call each other,
deploy one of them without its binding, then the other, and then the first again with it.

## From GitHub

A computer that deploys needs Blood and LLVM, as yours does. This workflow for GitHub Actions installs both, and deploys whenever something arrives on `main`:

```yaml
name: Deploy

on:
  push:
    branches: [main]

permissions:
  contents: read

jobs:
  deploy:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with:
          node-version: 24
      - uses: anomalyco/blood/.github/actions/setup-blood@v0.0.30
      - run: sudo apt-get update && sudo apt-get install -y --no-install-recommends clang lld
      - run: npm ci
      - run: blood test
      - run: npm run deploy
        env:
          CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}
          CLOUDFLARE_ACCOUNT_ID: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
```

Cloudflare's documentation says [how to get the token and the ID](https://developers.cloudflare.com/workers/ci-cd/external-cicd/github-actions/#1-authentication).

When a Worker isn't at the top of the repository, the last steps need a `working-directory` such as `apps/api`: `npm ci` runs where the `package-lock.json` is, `blood test`
where the `workspace.blood` is, and `npm run deploy` in the folder of each Worker. `setup-blood` reads in `workspace.blood` which version of Blood you want. When that file isn't at
the top either, this step needs its folder, too: `with: { working-directory: apps/api }`.

When `cf deploy` notices that somebody has changed the Worker elsewhere since the last deployment, such as its settings in the dashboard, it stops here, and
`npm run deploy -- --force` overwrites the change. It doesn't notice everything: code that was edited in the dashboard can be overwritten without a word.

Cloudflare's own service for this, Workers Builds, has neither Blood nor `wasm-ld`.
