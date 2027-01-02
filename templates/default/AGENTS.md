This is a Cloudflare Worker written in Blood (`package.blood`, and `.blood` files in `src/`).
Run `npm install` first: it brings the library, and without it Blood can't check, test or build anything.
Run `blood guide` for syntax/laws, `blood guide std` for typed stdlib signatures, and `blood guide list` for all topics.
Run `blood map --sig 'workers.*'` for what the library has, and `blood show --docs workers.on_fetch` for one of its functions.
Read the library's page about a topic before you write code for it, such as `node_modules/workers-blood/docs/kv.md`. It also says what goes into `cloudflare.config.ts`.
`node_modules/workers-blood/README.md` lists the pages, and links to examples. They are for the installed version, and those on GitHub can be for a newer one.
With npm workspaces, this `node_modules` is at the root of the repository.
Run `blood check` and `blood test` after edits (both auto-sync disk).
Run `npm run dev` to start the Worker. `blood run` can't.
Run `npm run deploy` to deploy it, and never `wrangler deploy`, which doesn't read `cloudflare.config.ts`.
