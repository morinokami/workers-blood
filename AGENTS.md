# Commands

- Set up a clone: `vp install && vp run check`. The second command also downloads Blood's packages, and `blood map --sig 'workers.*'` and `test/compat.test.js` fail without them
- Check all types, and the style of everything but Blood: `vp run check`. Run it after every change, because `blood test` only compiles what the tests reach. The first time takes a minute, and later ones seconds
- Correct the style: `vp check --fix`. `vp` is the command of [Vite+](https://viteplus.dev/guide/), and `vite.config.ts` its configuration
- `vp check` and `vp test` leave out Blood. `vp run check` and `vp run test` are the scripts in `package.json`, and include it
- Without a global `vp`: `pnpm install`, and then `pnpm exec vp` in place of `vp`
- Tests in Blood: `blood test`, or some of them: `blood test pkg/workers -k form`
- One test file in JavaScript: `vp test test/workerd/kv.test.js`
- One test of it: `vp test test/workerd/kv.test.js -t integer`
- All tests in JavaScript: `vp test`. That takes several minutes, so begin with the files that your change can reach
- After a change in the docs, or to something that is public: `vp test test/docs.test.js test/compat.test.js`
- Move to another version of Blood: `.github/workflows/newest-blood.yml` has the commands. It tries the newest version with them every day. The `UPGRADE.md` of
  [Blood's release](https://github.com/anomalyco/blood/releases) says what has changed
- Blood is new, so look things up: `blood guide language`, `blood guide naming`, `blood map --sig 'std.Vec.*'`, `blood show --docs std.Vec.get`

# Conventions

- A name is what Cloudflare's JavaScript API calls the thing, in Blood's spelling: `getWithMetadata` is `get_with_metadata`. Where Blood's standard library has a word of its
  own, that one wins, such as `contains` for `has`
- `json<T>()` decodes the content, and `metadata_json<T>()` a field. `get_many` and `delete_many` take a list of any length, and split it where Cloudflare has a limit.
  `delete_all` leaves nothing. `on_command` and `run.command` are for work without a result, `on_call` and `run.do` for work with one.
  `start_get` is `get` for those who don't want to wait yet: it returns a `workers.Promise`, and only `wait` fails. Its operation is `priv` and returns `.None` by default,
  so that it never goes past a layer that has a `get`
- Options are the last parameter before a closure: a struct with a default for every field, so that callers write `NOTES.put(key, value, ttl: .Some(day))`. The operations of a
  service take the whole struct
- A service has a layer that calls JavaScript and one that works in memory for tests. "Adding a binding" in `docs/how-it-works.md` has the steps, also for one more function
- Code in `README.md` and `docs/` is a copy of code in `examples/`, `templates/` or `test/fixtures/`, where it compiles and runs. Change both
- `README.md` and `docs/` only say what holds and what to do about it. When and how something was tried, and with which version, goes into the commit message
- This repository uses Vite+ with pnpm. What is for users says `npm` and `npx`, because those come with Node.js: the examples, the template, and the docs other than "Development" in
  `README.md` and `docs/how-it-works.md`
- An error message begins in lower case, has no period at the end, and says what to do about it
- The JavaScript in `src/` has no dependencies, and the packages in `pkg/` only have some that come with Blood. Keep it that way

# Compatibility

- `test/fixtures/compat` uses everything that is public, and stands for the programs of others. When it doesn't compile any more, your change breaks them: find another way,
  or ask, unless you were asked for just that. To rename a function, keep the old name as one that calls the new one
- What you add has to go into it too, with its options and without them, but not into the layers and literals that are there: they are from before. A new function or type
  breaks nothing, nor does a `pub` field with a default, a parameter with a default behind all others, or an operation with a body. A new service in `workers.Live` only breaks
  programs that list the layers one by one, as `main` does at its end. That is all right: add its `Live` layer there
- The fixture doesn't notice when a default changes, when a function does something else, or when what is stored elsewhere has another form, such as the results of steps,
  messages in a queue and attachments of a WebSocket. That breaks programs as well
- `workers.internal`, `src/runtime` and the words of messages can change at any time
- Until 0.1.0, every release raises the third number of the version, also one that breaks programs: npm takes `^0.0.1` for 0.0.1 alone, so nobody gets another one unasked.
  From 0.1.0 until 1.0, a release that breaks programs raises the second number, and any other the third

# Gotchas

- `templates/default` and `test/fixtures/{existing,monorepo,project,same-package}` are projects of their own. Neither `vp run check` nor `blood test` sees their Blood code, but
  `test/cli/project.test.js` does. That takes three minutes. For a change in the template, `-t "own tests|in workerd"` is enough
- `templates/default/AGENTS.md` is for the projects that `workers-blood init` makes, and not for this repository
- `docs/*.md` and the code in `examples` are in npm's package too, because agents read them in `node_modules`. `files` in `package.json` goes before `.gitignore`, so name there what
  belongs in the package, and not a folder in which somebody can have a build or a `.dev.vars`
- Write `pub` or `priv` in front of every function, type and constant, also in the examples and the docs. What has neither is public today, and a later Blood will
  hide it. `test/fixtures/compat` does without, because it stands for the programs of others, and so do the operations of services and layers. In a service, `priv`
  seals an operation: nobody else can call it then, or write a layer for it
- When a function keeps a `str` that it gets, or hands it to a service whose result can hold text, write `copy_of(name)` and not `name.clone()`. Otherwise a function that
  passes on a `str` of its own can't return the result when it is called with a view such as `req.path()`. Test it with such a function
- What a closure fails with goes to whoever wrote the closure. If your function has to know, take one that returns a `Result`, as `workers.on_fetch` does
- `main` runs for every event, and once in Node when a Worker is built
- `test/workerd/example-postgres.test.js` needs `DATABASE_URL`. `.github/workflows/ci.yml` has one that works
- Only the `package.json` of the repository may have `vite-plus`. In that of an example, a template or a fixture, `cf` would take the Worker for a project of Vite, and not build
  its Blood code
- `pnpm dlx --package=vite-plus@<version> vp migrate --no-interactive` updates Vite+. Its version is in `pnpm-workspace.yaml`, next to that of `vite`, which belongs to it
- Don't deploy to try something. After `npm install` in a folder of `examples`, `npx cf dev` runs that Worker here, and `npx cf deploy --dry-run` says what would happen. A fixture
  with a `wrangler.jsonc` runs with `npx wrangler dev`: don't let `cf` migrate it. `wrangler deploy` doesn't read `cloudflare.config.ts`
- Some things only show on Cloudflare's network. For those, `npx cf deploy --temporary-account` puts a Worker there for an hour, while nobody is logged in. Ask before you do, because
  it accepts Cloudflare's terms. The claim URL that it prints is a secret. "Without an account" in `docs/deploying.md` says what doesn't work there
