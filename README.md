<p align="center">
  <img src="docs/mascot.png" alt="A cloud with a face, arms and legs, orange at the top and red at the bottom. A red drop falls from it." width="360">
</p>

# workers-blood

Write [Cloudflare Workers](https://workers.cloudflare.com) in [Blood](https://blood-lang.org).

```blood
/// A link shortener that keeps its links in Workers KV.
namespace app

priv const LINKS: workers.Kv.Namespace = workers.kv("LINKS")

priv fn handle(req: workers.Request) -> workers.Response needs { workers.Kv } fails { workers.Error } {
    match LINKS.get(req.path())? {
        .Some(url) => .redirect(url)
        .None => fail workers.Error { status: 404, message: "there is no such link" }
    }
}

pub fn main() {
    provide { workers.Live } {
        workers.on_fetch { req => try handle(req) }
    }
}

test "follows links" {
    provide { workers.Memory } {
        LINKS.put("/blood", "https://blood-lang.org")?
        assert handle(.get("/blood"))?.header("location") == .Some("https://blood-lang.org")
    }
}
```

`needs` names the services that a function uses, and `fails` says how it can fail. `provide` supplies the services: Cloudflare's in `main`, and others in a test. When
Blood is new to you, `blood guide language` and `blood guide effects` explain what you see here.

- **Waiting is invisible.** `LINKS.get` returns the value, not a promise. The Worker handles other requests in the meantime. Promises are for
  [several things at once](docs/concurrency.md).
- **Tests need no Cloudflare.** KV, R2, D1, queues and most other bindings have a version in memory, and `blood test` runs in milliseconds.
- **Small.** The Worker above is 35 KiB when compressed, JavaScript included.
- **Every event is on its own.** It gets an instance of the program that no other event is using, in about 50 microseconds.
- **It uses Cloudflare's own tools.** [`cf`](https://developers.cloudflare.com/cf/) runs and deploys the Worker, and `cloudflare.config.ts` looks the same as for any other.

> [!WARNING]
> Blood is at an early stage, and says so itself: every version may break your code, and its cryptography is unaudited. This library is as new. It was
> tested in Cloudflare's runtime on a computer, and most of it on Cloudflare's network too, but [not everything](docs/limits.md#what-was-tested).
> Don't build your business on it today.

## Get started

You need

- Linux, or macOS 15 or newer on Apple silicon. So far, Linux on ARM is untested. Windows isn't supported
- [Blood](https://blood-lang.org) 0.0.30. This installs it as the default, also next to a newer one:

  ```bash
  curl -fsSL https://blood-lang.org/install.sh | sh -s -- --version 0.0.30
  ```

- Clang 16 or newer, and LLVM's linker for WebAssembly
  - On Linux: `apt install clang lld`. Those of Ubuntu 22.04 are too old, and [apt.llvm.org](https://apt.llvm.org) has newer ones for it. With an ARM processor,
    `blood test` needs Clang 18 or newer
  - On a Mac: `brew install llvm lld`. `blood test` needs Clang 18 or newer, or Apple's 17, which comes with Xcode 16.3 and its Command Line Tools
- [Node.js](https://nodejs.org) 24 or newer

Then make a Worker, and run it:

```bash
npx workers-blood init my-worker
```

```bash
cd my-worker && npm install && npm run dev
```

- `npm run dev` runs the Worker in `src/main.blood`, and builds it again whenever you change it. The first build can take a minute, because it compiles the library too. When
  the Worker has a mistake, the terminal shows Blood's message, above a long report of Wrangler's, and requests wait until you have repaired it.
- `blood test` runs the Worker's tests.
- `npx cf auth login` logs you in to Cloudflare, and `npm run deploy` puts the Worker there.

To try the link shortener from the top of this page, put it into `src/main.blood`, and in `cloudflare.config.ts`, replace `env: {},` with the namespace that it uses:

```ts
env: { LINKS: bindings.kv() },
```

It has no links yet, so every address gives a 404. This stores one on your computer, and then `http://localhost:8787/blood` leads to Blood's website:

```bash
npx cf kv keys put /blood --body https://blood-lang.org --namespace-id LINKS --local
```

You can also [add the library to a project](docs/existing-projects.md) that you already have.

## What it covers

The names are those of Cloudflare's JavaScript API in Blood's spelling. If you know that API, [this page](docs/from-javascript.md) has the calls of both side by side.

|                                                               | In Blood                                                                     |                                                                               |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| HTTP requests, streaming, work after the response             | `workers.on_fetch`, `workers.stream`, `workers.send`                         | [Requests and responses](docs/requests.md)                                    |
| Routes, cookies                                               | `workers.router`, `with_cookie`                                              | [Routing and cookies](docs/routing.md)                                        |
| APIs with Blood's package `http`                              | `workers.http.on_fetch`                                                      | [APIs](docs/apis.md)                                                          |
| Changing HTML on its way                                      | `workers.rewrite_html`                                                       | [Rewriting pages](docs/html.md)                                               |
| Requests to other servers and Workers                         | `workers.fetch`, `workers.service_binding`                                   | [Requests and responses](docs/requests.md#sending-requests)                   |
| Several things at once                                        | `workers.start_fetch`, `workers.fetch_all`, `start_get`, `start_call`        | [Several things at once](docs/concurrency.md)                                 |
| WebSockets                                                    | `workers.websocket`, `workers.accept_websocket`, `workers.connect_websocket` | [WebSockets](docs/websockets.md)                                              |
| Workers KV                                                    | `workers.kv`                                                                 | [Workers KV](docs/kv.md)                                                      |
| R2                                                            | `workers.r2`                                                                 | [R2](docs/r2.md)                                                              |
| D1, and SQL in Durable Objects                                | `workers.sql.D1`, `workers.sql.Storage`                                      | [SQL](docs/sql.md)                                                            |
| Queues                                                        | `workers.queue`, `workers.on_queue`                                          | [Queues](docs/queues.md)                                                      |
| Workflows                                                     | `workers.workflow`, `workers.define_workflow`                                | [Workflows](docs/workflows.md)                                                |
| Mail                                                          | `workers.email`, `workers.on_email`                                          | [Email](docs/email.md)                                                        |
| The cache                                                     | `workers.cache`                                                              | [The cache](docs/cache.md)                                                    |
| TCP, and with it Postgres and Redis                           | `workers.connect`, `workers.hyperdrive`, `std.sys.Net`                       | [TCP, Postgres and Redis](docs/databases.md)                                  |
| Cron triggers, tail Workers, Workers RPC                      | `workers.on_scheduled`, `workers.on_tail`, `workers.on_call`                 | [Schedules, entrypoints and Durable Objects](docs/classes.md)                 |
| Durable Objects                                               | `workers.define_durable_object`                                              | [Schedules, entrypoints and Durable Objects](docs/classes.md#durable-objects) |
| What Durable Objects store                                    | `workers.Storage`                                                            | [Storage of Durable Objects](docs/storage.md)                                 |
| Variables, secrets, logs, traces, clock, random bytes         | `std.sys.Env`, `std.Log`, `std.time`, `std.sys.Random`                       | [Variables, logs and time](docs/platform.md)                                  |
| Workers AI, Analytics Engine, rate limits and everything else | `workers.Js`                                                                 | [Using the rest of JavaScript](docs/javascript.md)                            |

More pages: [existing projects](docs/existing-projects.md), [testing](docs/testing.md), [deploying](docs/deploying.md), [limits](docs/limits.md), and
[how it works](docs/how-it-works.md). In a project, `blood map --sig 'workers.Kv.*'` lists what there is, and `blood show --docs workers.Kv.Namespace.put` explains one of them.
`node_modules/workers-blood/docs` has these pages for the version that is installed, also for [coding agents](docs/existing-projects.md#an-agentsmd-or-a-claudemd).

## Examples

|                                                              |                                                                                                 |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| [`kv`](examples/kv/src/main.blood)                           | A link shortener that keeps its links in Workers KV                                             |
| [`router`](examples/router/src/main.blood)                   | A shopping list without a database: the browser keeps it in a cookie                            |
| [`durable-objects`](examples/durable-objects/src/main.blood) | Counters, each a Durable Object, which start again when nobody counts for a while               |
| [`chat`](examples/chat/src/main.blood)                       | Chat rooms over WebSockets, which sleep while nobody says anything, with a page for the browser |
| [`queues`](examples/queues/src/main.blood)                   | A shop that takes orders right away and packs them later                                        |
| [`workflows`](examples/workflows/src/main.blood)             | A newsletter that waits for days until its readers have confirmed their address                 |
| [`r2`](examples/r2/src/main.blood)                           | A file store in R2                                                                              |
| [`d1`](examples/d1/src/main.blood)                           | An API for notes in a D1 database, with migrations and tests                                    |
| [`http-app`](examples/http-app/src/main.blood)               | An API for notes, written with Blood's package `http`. It also runs without Workers             |
| [`postgres`](examples/postgres/src/main.blood)               | A guestbook in Postgres, which Blood's own client reaches through Hyperdrive                    |

To try one, run this in a clone of the repository, and then what the first lines of the example say:

```bash
cd examples/kv && npm install && npm run dev
```

## Related projects

- [workers-go](https://github.com/syumai/workers-go), [workers-lua](https://github.com/Cherry/workers-lua), [workers-rs](https://github.com/cloudflare/workers-rs): the same idea
  for other languages, and the inspiration for this one.
- [artery](https://github.com/matthewp/artery) is a web framework in Blood that runs on Workers, with KV, R2, D1 and Durable Objects. It brings its own routes, commands and
  build. This library is one level below: a package and a build command, on which such a framework could be built.
- [blood-web](https://github.com/anomalyco/blood-web) is an experimental web framework by the makers of Blood. It has an adapter for Workers, but nothing for KV or
  D1 so far.

## Development

The repository uses [Vite+](https://viteplus.dev/guide/), whose command `vp` also brings the right version of pnpm:

```bash
vp install
```

```bash
vp run check && vp run test
```

`vp run check` checks the types of the Blood and the JavaScript code, and the style of everything but Blood. `vp check --fix` corrects the style. `vp run test` runs the
Blood tests natively, and the others in workerd. [How it works](docs/how-it-works.md) explains the parts.

Without a global `vp`, run `pnpm install`, and then `pnpm exec vp` in place of `vp`.

## License

[MIT](LICENSE)
