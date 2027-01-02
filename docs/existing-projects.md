# Existing projects

`init` starts something new. This page is about what you have already:

- A program in Blood. The Worker can be [a package next to it](#a-worker-next-to-your-program), or a part of [the same package](#a-worker-in-the-same-package).
- [A front end, or a Worker in JavaScript](#a-front-end-or-a-worker-in-javascript).
- [A Worker with a `wrangler.jsonc`](#a-project-with-wranglerjsonc).
- [An `AGENTS.md` or a `CLAUDE.md`](#an-agentsmd-or-a-claudemd) for coding agents.

Not all code can run in a Worker. There are no files, processes or threads, and nothing stays in memory from one event to the next. The page about [limits](limits.md) says more.
The library also needs Blood 0.0.30, and all packages of a workspace are compiled by the same version. So yours have to work with this one.

## A Worker next to your program

A Worker can be a package of its own that uses your other packages. Start it in a folder of the project:

```bash
npx workers-blood init worker
```

```bash
cd worker && npm install && rm workspace.blood
```

Blood only finds packages in the same workspace, so there is one `workspace.blood` for everything, at the top of the project. If you have one, add the last two of these `members`
to it. If you have none, write it. This is for a project with one package, `hello`, whose `package.blood` is at the top too:

```blood
Workspace {
    toolchain: "0.0.30"
    members: [
        "."
        "worker/src"
        "worker/node_modules/workers-blood/pkg/workers"
    ]
}
```

In a workspace, only `workspace.blood` can have a `toolchain`. If your `package.blood` has one, delete it there.

Now the Worker can depend on `hello`. In `worker/src`, run:

```bash
blood pkg add ../..
```

When `hello` has dependencies of its own, Blood can refuse this at first, and say which `--caps` it takes. It builds the Worker without the `test_deps` of `hello`, so tests that
use one of those have to be in a file such as `main_tests.blood`.

After that, `hello.greet()` works in `worker/src/main.blood`, and `npm run dev` in `worker` runs the Worker. `blood run` still runs `hello`, and `blood test` runs the tests
of both.

**After a `git clone`, `npm install` in `worker` comes first**, also for those who only want `hello`, and in CI. Until Blood finds all `members`, it refuses the whole workspace.

`workspace.blood` is at the top of the project now, so its path in `worker/wrangler.config.ts` has to change. The files of `hello` go there too, so that `cf dev` builds the Worker
again when something changes in them:

```ts
watchDir: ["src", "../main.blood", "../package.blood", "../workspace.blood"],
```

If the code of `hello` is in a folder, name the folder instead, such as `"../src"`. When Git changes a file that the list names itself, as `git checkout`, `git pull` and
`git stash` do, start `cf dev` again, because it can miss later changes of that file.

When your program is a server with Blood's package `http`, the Worker can answer with [the same `http.App`](apis.md#the-same-api-without-workers). For that, add
`"worker/node_modules/workers-blood/pkg/workers/http"` to the `members`, and `http` and `workers.http` to the [`deps`](apis.md#setup) of the Worker. The `grants` for `http` can
stay in your `package.blood`, and count for the Worker too.

## A Worker in the same package

A package can also have a program and a Worker. `init` doesn't help with that, so there is more to write. These steps are for a package such as the one that `blood new hello`
makes, in the folder with its `package.blood`. When others get your package from Git, put the Worker [next to it](#a-worker-next-to-your-program) instead: Blood doesn't fetch
packages that depend on something in `node_modules`.

The tools come first. This is for a folder without a `package.json`. If you have one, leave out the first line, and add `"type": "module"` and the two scripts to yours. Because of
`"type": "module"`, JavaScript files that use `require` or `module.exports` have to end in `.cjs`. If your `package.json` lists Vite or another framework, put the Worker
[next to your program](#a-worker-next-to-your-program) instead, because `cf` [would run the framework](limits.md#tools).

```bash
echo '{ "type": "module", "scripts": { "dev": "cf dev", "deploy": "cf deploy" } }' > package.json
npm install --save-dev workers-blood cf wrangler
```

The library is a package next to yours. A `workspace.blood` says so:

```blood
Workspace {
    toolchain: "0.0.30"
    members: [".", "node_modules/workers-blood/pkg/workers"]
}
```

This lets your package use it:

```bash
blood pkg add ./node_modules/workers-blood/pkg/workers --caps Clock --allow-ffi
```

The Worker has a `main` of its own, in `worker.blood`:

```blood
namespace hello.worker

pub fn main() {
    provide { workers.Live } {
        workers.on_fetch { _ => workers.Response.text(hello.greet()) }
    }
}
```

`cloudflare.config.ts` describes the Worker. The settings that the other pages show go inside `worker`, and this imports what they need:

```ts
import { bindings, defineConfig, exports, triggers } from "cf/config";

export default defineConfig({
  worker: { name: "hello", compatibilityDate: "2026-12-17", entrypoint: "build/index.js", env: {} },
});
```

`wrangler.config.ts` says how to build it, which `main` is the one of the Worker, and which files to build it again for:

```ts
import { defineWranglerConfig } from "wrangler/experimental-config";

export default defineWranglerConfig({
  build: {
    command: "npx --no workers-blood build . --entry hello.worker.main",
    watchDir: ["main.blood", "worker.blood", "package.blood", "workspace.blood"],
  },
  minify: true,
});
```

When Git changes one of these files, as `git checkout`, `git pull` and `git stash` do, start `cf dev` again, because it can miss later changes of that file.

These don't belong in Git, so add them to `.gitignore`. The lines with a `!` keep examples that name the variables without their values:

```
node_modules/
build/
.cloudflare/
.wrangler/
.dev.vars*
!.dev.vars.example
.env*
!.env.example
```

Now `npm run dev` runs the Worker, `npm run deploy` [puts it on Cloudflare](deploying.md), and `blood run` still runs the program that was there before. After a `git clone`, run
`npm install` before anything else, because Blood doesn't find the library until then.

Some packages need something else:

- When the code is in `src`, `worker.blood` goes there too, and in `watchDir`, `"src"` takes the place of `"main.blood"` and `"worker.blood"`. That also notices new files. `["."]`
  doesn't work, because every build writes into `build` and would start the next one.
- When there is a `workspace.blood` further up, add the library to its `members`, with the path from there, such as `"app/node_modules/workers-blood/pkg/workers"`. In `watchDir`,
  `"../workspace.blood"` takes the place of `"workspace.blood"`.
- In a workspace, only `workspace.blood` can have a `toolchain`. If `package.blood` has one, delete it there.
- If `package.blood` limits its `caps`, they have to include `.Clock`.

## A front end, or a Worker in JavaScript

These stay as they are, and the Worker in Blood gets a folder of its own. `init` makes it, and says how to start it:

```bash
npx workers-blood init worker
```

This is how the two work together:

- For a front end, `worker/wrangler.config.ts` names the folder that it is built into, as in `assetsDirectory: "../dist"`. Only
  [paths without a file](requests.md#static-files) reach the Worker. Build the front end before the first `cf dev`, which doesn't start without this folder, and before every deployment.
  When you build it again while `cf dev` runs, save a file of the Worker afterwards, or start `cf dev` again: it finds new files only when it builds the Worker. While you work on
  the front end with a server of its own, such as Vite's, that one has to pass on what is for the Worker: `server: { proxy: { "/api": "http://localhost:8787" } }` in Vite's
  configuration.
- A Worker in JavaScript can [call the methods](classes.md#service-bindings-and-rpc) of one in Blood, and the other way round. On your computer, a `wrangler dev` and a
  `cf dev` find each other too.

## A project with `wrangler.jsonc`

Wrangler, Cloudflare's older tool, can run and deploy a Worker in Blood too. It reads `wrangler.jsonc` in place of the two `.config.ts` files:

```jsonc
{
  "name": "my-worker",
  "main": "build/index.js",
  "compatibility_date": "2026-12-17",
  "build": { "command": "npx --no workers-blood build", "watch_dir": ["src", "workspace.blood"] },
  "minify": true,
}
```

The commands are `npx wrangler dev` and `npx wrangler deploy`, and the bindings have
[other names](https://developers.cloudflare.com/cf/wrangler/reference/#configuration-fields). For example, `LINKS: bindings.kv()` is `"kv_namespaces": [{ "binding": "LINKS" }]`.

`workers.workflow("Signup")` finds a workflow of the Worker itself only if `wrangler.jsonc` has it in `exports`, which takes Wrangler 4.142 or newer:
`"exports": { "Signup": { "type": "workflow", "name": "signups" } }`. One in `workflows` goes by the name of its `binding`, as in `workers.workflow("SIGNUPS")`.

`npx cf migrate` writes the files for `cf` from this one. After that:

- Change the scripts in `package.json` to `cf dev` and `cf deploy`, and add `"type": "module"`. If something else runs `npx wrangler deploy`, such as a workflow on GitHub, have it
  run `npm run deploy` in the same commit. Without `wrangler.jsonc`, Wrangler can [put a folder in place of the Worker](deploying.md#the-two-configuration-files).
- `cf migrate` suggests removing the bindings of the Worker's own Durable Objects and workflows. When you do that, the program has to name the class in place of the binding, as in
  `workers.durable_objects("Counter")`.
- When a `bindings.d1` has no `id`, give it the one that `npx cf d1 list` shows, because [`cf d1 migrations apply`](sql.md#d1) takes nothing else. On your computer, the ID stands
  for another database, which starts empty.
- To keep the data on your computer, run `mkdir -p .cloudflare && cp -r .wrangler/state .cloudflare/` before the first `cf dev`.
- Delete `wrangler.jsonc`, so that nobody changes only one of the two.

## An `AGENTS.md` or a `CLAUDE.md`

The `AGENTS.md` that `init` writes sends coding agents to these pages in `node_modules`, where they match the version that is installed. Without `init`, there is no such file, and an
agent that starts at the top of your project can miss the one in `worker`. So add this to the file that your agents read:

```markdown
The Worker is written in Blood with the library workers-blood. Before you write code for it, read the library's pages about what you need.
They are in `node_modules/workers-blood/docs`, and `node_modules/workers-blood/README.md` lists them.
```

When the Worker is in `worker`, both paths start with `worker/`.

An `AGENTS.md` from an older `init` sends agents to the pages on GitHub, which can be for a newer version than yours. Put the two lines in place of the sentence with
`github.com/morinokami/workers-blood/tree/main/docs`.
