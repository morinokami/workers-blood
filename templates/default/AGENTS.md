This is a Cloudflare Worker written in Blood (`package.blood`, and `.blood` files in `src/`).
Run `npm install` first: it brings the library, and without it Blood can't check, test or build anything.
Run `blood guide` for syntax/laws, `blood guide std` for typed stdlib signatures, and `blood guide list` for all topics.
Run `blood map --sig 'workers.*'` for what the library has, and `blood show --docs workers.on_fetch` for one of its functions. Its pages at
https://github.com/morinokami/workers-blood/tree/main/docs also say what KV, D1, queues and the like need in `cloudflare.config.ts`.
Run `blood check` and `blood test` after edits (both auto-sync disk).
Run `npm run dev` to start the Worker. `blood run` can't.
Run `npm run deploy` to deploy it, and never `wrangler deploy`, which doesn't read `cloudflare.config.ts`.
