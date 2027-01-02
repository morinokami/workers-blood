# Limits

What this library can't do, and what may surprise you. Cloudflare has [limits of its own](https://developers.cloudflare.com/workers/platform/limits/).

## State

- **Nothing stays in memory between two events**, not even in a Durable Object. `main` runs anew for each event, and what its layers and variables
  hold is gone afterwards. Keep state in a binding, or in the [storage of a Durable Object](storage.md). For a cache, there are
  [JavaScript's global variables](javascript.md#keeping-something-between-events).

## Concurrency

- **A Worker has no threads**, and Blood's structured concurrency doesn't run concurrently in one: with `std.tasks.PoolTasks`, `all` does one thing
  after the other, `race` doesn't race, `with_timeout` never gives up, and `std.tasks.sleep` doesn't sleep. The build warns when a program uses
  it. `std.time.sleep` is fine.
- Even so, requests, calls and reads of KV can [be on their way at once](concurrency.md). To limit how long a request takes, set the `timeout` option of
  `workers.fetch`.
- **Read the body of each response, or `cancel()` it, before you send the next request.** About eight responses can be open at a time in one event, when they
  come from servers on Cloudflare's network. The next request waits until all of the body of one of them is there, and most of a large body only comes when
  somebody reads it. A WebSocket to such a server counts for as long as it is open. What your other Workers and Durable Objects answer doesn't count.
- A Worker behind a service binding shares the eight with the event that calls it. In a Durable Object, all messages of one WebSocket share them, and so do all
  calls that come from one event.
- While a request waits for its response, this library reads ahead the bodies of other responses that your program hasn't used yet, up to 96 MB in one event or
  one Durable Object. That is most of the memory that a Worker has for all its events. Reading ahead can begin with the seventh request, because Cloudflare's
  documentation doesn't mention the eight, and only promises [six](https://developers.cloudflare.com/workers/platform/limits/#simultaneous-open-connections).
- When these bodies are larger, or never end, the request that waits fails once nothing has come for 30 seconds. The `timeout` option sets another limit. You
  need it for streams of events, which never end but give something now and then, and next to what this library can't read ahead: WebSockets, bodies that your
  program has begun to read or has passed on, and those of another Worker that shares the eight.

## Standard library

- The clock, random bytes, environment variables, logging and standard output work. So does everything that only computes: JSON, hashes,
  signatures, compression, regular expressions, templates and so on.
- There are no files and no processes. A program that uses `std.sys.Fs`, for example, doesn't build. `std.sys.MemFs` works.
- Sockets are for connecting to a server over TCP, as [TCP, Postgres and Redis](databases.md) describes. A Worker in Blood can't be the server: this library has
  nothing for Cloudflare's `connect` handler, which is in beta.
- Some of it is large. Showing an `f64` as text adds about 18 KiB (compressed) to a Worker, `std.url.parse` 58 KiB, and the `regex` package 160 KiB.
  `std.url.parse_view` is stricter and normalizes nothing, but adds only 7 KiB. `req.path()` and `req.query(…)` don't need `std.url`.

## Numbers

- JavaScript's numbers are exact up to 2^53. In JSON, this library keeps every 64-bit integer exact, in both directions. In JavaScript, one past 2^53 is a `BigInt`.
- When JavaScript sends such an integer as a number, it may have been rounded already. So it fails to decode as an integer, rather than arrive as another one. An `f64` takes it.
- In a `workers.Js.Value.Number`, an integer past 2^53 is rounded.

## Memory and size

- A Worker has 128 MB of memory for all the events it handles at once. By default, every event takes at least 320 KiB, plus what the program allocates.
- 256 KiB of that are Blood's stack. Large local arrays and deep recursion can fill it. Then the event fails, and the log says `the stack is full (see --stack)`.
  `--stack 1024` makes it larger, behind `workers-blood build` in `wrangler.config.ts`. Reading a JPEG with Blood's package `image` takes nearly
  all of the 256 KiB, and sometimes more, so use `--stack 512` for that. V8, which runs the program, has a stack of its own that
  nobody can make larger. When that one is full, the error is `RangeError: Maximum call stack size exceeded`. In `cf dev` that can happen
  after a few hundred calls inside each other, depending on the function, and later in a release build.
- Don't let a handler wait for something that may never come: set the `timeout` of `workers.fetch`, `workers.connect`, `workers.connect_websocket` and `receive`.
  Calls of another Worker's methods have none. Cloudflare gives such a handler up at some point: a Worker's method half a minute after its caller has left, and a
  schedule, a batch of messages, an alarm, or a Durable Object that nobody else waits for, after 15 minutes. Even after that, its memory stays taken. And until then, an
  object can't sleep, and costs money.
- What you attach to a WebSocket can have 16 KB, and what you store at a key of a Durable Object 8 MB. Cloudflare counts a small whole number as two or three
  bytes, but as nine once the same field of another object had a number like `0.5`, even long before and in another value. So a value that just fits can be
  refused later. `workers.Memory` only looks at the value itself. Leave room when yours has many numbers.

## Errors

- A trap in the log names the Blood functions that were running, but no lines. In a release build, a function may have become a part of the one that calls it, up to
  `main`. `workers-blood build --dev` keeps them apart.

## The compatibility date

- Set `compatibilityDate` in `cloudflare.config.ts` to 2026-12-01 or later, as a new project has it.
- Before 2026-11-17, a Worker doesn't learn that a client has left, unless it has the flag `enable_request_signal`. Its program goes on, and when it waits for more than
  30 seconds longer, it can stay in memory. The log has a warning about this.
- Before 2026-12-01, the log of a trap names only the function that it happened in, and not the ones that called it.
- Before 2026-04-21, a failure that goes [from one Worker to another](classes.md#service-bindings-and-rpc) loses its status.
- Before 2025-11-17, a Worker needs a binding for its own Durable Objects, workflows and entrypoints too, unless it has the flag `enable_ctx_exports`.

## Tools

- Blood is young, and every version may change the language. This library was written for and tested with Blood 0.0.30. That is why `workspace.blood` names this
  version in a new project. When you have another one, the command in [Get started](../README.md#get-started) installs this one next to it. It also
  becomes the default for projects that ask for no version, such as those from `blood new`. Projects that ask for a newer one still get that. In those that ask for an
  older one, Blood says what to do.
- Cloudflare's own build service, Workers Builds, has neither Blood nor `wasm-ld`. Deploy from your computer, or [from GitHub](deploying.md#from-github).
- Blood reads no packages through symbolic links. With pnpm, set `nodeLinker: hoisted` in `pnpm-workspace.yaml`.
- With the workspaces of npm or pnpm, all Workers of a repository [share one `workspace.blood`](deploying.md#several-workers-in-one-repository).
- When the `package.json` of a Worker lists Vite, Astro or another framework that `cf` knows, `cf` runs that and doesn't build the Worker. Keep such a front end in a folder with a
  `package.json` of its own, and name what it builds in `wrangler.config.ts`, as in `assetsDirectory: "web/dist"`.
- The tools were only tested on Linux with an x64 processor, and on macOS with Apple silicon. Nobody has tried them on Linux with an ARM processor yet. Windows isn't supported.

## What was tested

- The tests of this library run in workerd, the open source runtime that Cloudflare runs Workers in, on computers with Linux and macOS. The one with Postgres only runs on Linux.
- On 2026-12-29, with an earlier version of Blood, most of them also passed on Cloudflare's network, in a [temporary account](deploying.md#without-an-account). `cf deploy` put
  the Workers there: those of the tests, a project from `init`, and all [examples](../README.md#examples) except those for R2 and Postgres. The requests came from other Workers,
  and from the internet to the `workers.dev` addresses, with curl, Node.js and Chrome. Nobody has tried a Worker at a domain of its own.
- On 2026-12-31, R2 worked there too, with an earlier version of Blood and in an ordinary account. The tests found a few differences from workerd: in
  [uploads in parts](r2.md#multipart-uploads), for [bodies without a length](r2.md#good-to-know), and in details such as the words of errors.
- On 2027-01-01, the release of that day ran there too, in temporary accounts again. This time it was requests, rewritten pages, caches, SQL in D1 and in Durable Objects,
  WebSockets, TCP, the package `http`, queues, a workflow, a project from `init`, and six of the examples. No defect came up, but not every test can tell there: some look into
  the log, for example.
- On the same day, [spans](platform.md#traces) did there what they do in workerd, also in a Durable Object, and when the program fails or traps. Nobody has seen them in
  Cloudflare's dashboard, because a temporary account has no access to its traces.
- Not tried there: receiving mail, schedules, tail Workers, Postgres, Redis, Hyperdrive, the Secrets Store, Durable Objects with `legacy-kv`, reading
  [many keys of KV at once](kv.md#many-keys-at-once), and [`start_fetch`, `start_get` and `start_call`](concurrency.md). Sending mail got as far as Cloudflare's refusal, because
  the account had no domain.
- TCP with and without TLS, StartTLS and WebSockets also worked there with a few servers on the internet. The tests have servers of their own.
- All of it depends on [JSPI](how-it-works.md#waiting-without-await), which Cloudflare's documentation doesn't mention yet.
