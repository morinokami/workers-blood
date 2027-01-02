# APIs and clients with the package `http`

Blood comes with a package, [`http`](https://github.com/anomalyco/blood/tree/HEAD/pkg/http), that has a router, APIs that are declared as a
service, streamed responses and an HTTP client. The package `workers.http` runs what you write with it on Workers. The same code still works in a
server of its own, so you can move a program from one to the other, or share parts of it.

For a few routes [`workers.on_fetch`](requests.md) is enough, and makes a smaller Worker: `http` adds 40 to 60 KiB after compression.

## Setup

Add `http` and `workers.http` to the `deps` in `src/package.blood`, next to `workers`:

```blood
        Dep { name: "http", source: .Blood, caps: [.Clock, .Fs, .Net, .Process, .Random, .Scheduler] }
        Dep { name: "workers", caps: [.Clock], allow_ffi: true }
        Dep { name: "workers.http", caps: [.Clock, .Fs, .Net, .Process, .Random, .Scheduler] }
```

`workers.http` is in the same npm package as `workers`. It becomes another member in `workspace.blood`, which also has to approve what the packages
behind `http` use:

```blood
    members: [
        "src"
        "node_modules/workers-blood/pkg/workers"
        "node_modules/workers-blood/pkg/workers/http"
        // ...
    ]
    grants: [
        Grant { via: ["http", "schedule"], source: .Blood, caps: [.Clock] }
        Grant { via: ["http", "tls"], source: .Blood, caps: [.Fs] }
        Grant { via: ["http", "tls.io"], source: .Blood, caps: [.Fs, .Net] }
        // ...
    ]
```

Blood takes one grant for each package. When there is one for `tls` or `tls.io` already, as for [Postgres](databases.md#postgres), it counts for `http`
too.

Then `blood pkg lock` downloads the packages and writes `package.lock`, which belongs in your repository. The capabilities, except
`.Clock`, are for the servers and clients that `http` has for a computer. This library uses none of those, so your Worker doesn't contain them.

## An API

Declare the API as a service, implement it as a layer, and let `workers.http.on_fetch` answer with the `http.App` that the `derive` makes.
[`examples/http-app`](../examples/http-app) keeps notes in [Workers KV](kv.md):

```blood
@derive(http.Api)
pub service Notes {
    @http.get(path: "/notes")
    fn list() -> Vec<str> fails { StoreError }

    @http.get(path: "/notes/{id}")
    fn get(id: str) -> Note fails { NotFound, StoreError }

    @http.post(path: "/notes", status: 201)
    @http.body(draft)
    fn add(draft: Note.Draft) -> Note fails { StoreError }
    // ...
}

/// The notes are out of reach. Clients only see the status.
@derive(Copy, Show)
pub struct StoreError {}

impl http.Status for StoreError {
    fn status(_e: Self) -> u16 { 503 }
}

priv const STORE: workers.Kv.Namespace = workers.kv("NOTES")

pub layer Notes.InKv: Notes needs { workers.Kv, std.sys.Clock, std.sys.Random, std.sys.Stdio } {
    // ...
    fn get(id: str) -> Note fails { NotFound, StoreError } {
        let note = STORE.get_json<Note>(id) catch { e => fail store_error(e) }
        note ?? fail NotFound {}
    }
    // ...
}

priv fn store_error(e: workers.Error) -> StoreError needs { std.sys.Stdio } {
    std.sys.Stdio.eprintln("KV: $e")
    StoreError {}
}

pub fn main() {
    provide { workers.Live, Notes.InKv, Notes.Http.App } { workers.http.on_fetch() }
}
```

An operation can only fail with errors that have an `http.Status`, and `workers.Error` has none. Turn it into an error of your own, and log the cause.

A test needs neither a server nor a Worker. `http.Call.Loopback` connects the client that the `derive` makes with the app:

```blood
test "a note can be added, read and deleted" {
    provide { workers.Memory, Notes.InKv, Notes.Http.App, http.Call.Loopback } {
        let api = Notes.Http.Client { base: "http://localhost" }
        let note = api.add(Note.Draft { text: "Buy garlic" })?
        assert api.get(note.id)? == note
        // ...
    }
}
```

## The same API without Workers

Another `main` serves the same app on a computer, with other layers under it:

```blood
pub fn main() fails { std.sys.IoError, http.RouteConflict } {
    provide { std.sys.Host, workers.Kv.Memory, http_app_example.Notes.InKv, http_app_example.Notes.Http.App } {
        std.sys.Stdio.eprintln("http://localhost:8080/notes")
        http.serve(8080)?
    }
}
```

It is in `server.blood`, in the namespace `http_app_example.server`, and `blood run http_app_example.server.main` starts it. These belong together:

| What answers    | A server of its own         | A Worker                           | One request                         |
| --------------- | --------------------------- | ---------------------------------- | ----------------------------------- |
| `http.App`      | `http.serve(port)`          | `workers.http.on_fetch()`          | `workers.http.answer(req)`          |
| `http.Exchange` | `http.serve_exchange(port)` | `workers.http.on_fetch_exchange()` | `workers.http.answer_exchange(req)` |

A layer that keeps something in its fields remembers it for as long as the server runs, but in a Worker only until the request is answered. What has
to stay belongs in KV or in a Durable Object.

## An app next to other things

`workers.http.answer` answers one request with the app, so that a Worker can answer some requests itself, or check them first. This one also has an
OpenAPI document, which lists the routes of the API:

```blood
priv fn handle(req: workers.Request) -> workers.Response needs { http.App, workers.Streams } fails { workers.Error } {
    match (req.method, req.path()) {
        (.Get, "/openapi.json") => {
            let document = Notes.Http.contract().openapi()
            workers.Response.text(document).with_header("content-type", "application/json")
        }
        _ => workers.http.answer(req)?
    }
}
```

For this, `main` has `workers.on_fetch { req => try handle(req) }` in place of `workers.http.on_fetch()`. A [Durable Object](classes.md#durable-objects) gets an API the same
way: `object.on_fetch { req => try workers.http.answer(req) }`.

## Streamed responses

What an app answers is complete before the client gets any of it. An `http.Exchange` can also send a response piece by piece (`Pull`), or pass on the
one of another server (`Pipe`):

```blood
priv layer Events: http.Exchange needs { std.sys.Clock } {
    fn routes(mut b: http.RouterBuilder) fails { http.RouteConflict } {
        b.add(.Get, "/time", 0)?
        b.add(.Get, "/logo", 1)?
    }

    fn handle(_meta: http.RequestMeta, mut req: http.Request, _body: http.CompletedBody) -> http.Outcome {
        if http.unmatched_response(req) is .Some(answer) { return .Reply(answer) }
        match req.route_id() {
            0 => .Pull { head: .sse(), flight: .new(0) }
            _ => .Pipe { upstream: .get("https://example.com/logo.svg") }
        }
    }

    /// Tells the time every second.
    fn pull(_meta: http.RequestMeta, _flight: http.FlightId, mut out: std.bytes.Bytes) -> http.PullStep {
        std.time.sleep(std.time.seconds(1))
        out.push_str("data: ${std.time.format_rfc3339(std.sys.Clock.wall())}\n\n")
        .More
    }
}

pub fn main() {
    provide { workers.Live, Events } { workers.http.on_fetch_exchange() }
}
```

- `pull` can sleep, or wait for another server or a database, without holding up anyone else. In a server of its own it would hold up every client, and
  returns `.Wait` instead. Here it is asked again after 50 milliseconds whenever it has written nothing.
- `on_close` tells the exchange that the client left. In a Worker, it isn't called when the client leaves before the response starts, or when `pull` is still busy half a
  minute after the client left. After a trap it never is.
- The outcomes `Sse` and `Upgrade` need a server that goes on after the request, and fail here. For server-sent events, return `Pull` as above.
- An app with an `http.HeadGate` in front of it is an exchange too: provide the app, the gate and `http.Exchange.FromAppGated`.

## Requests with `http.Client`

`workers.http.Fetch(to)` is the `http.Client` of a Worker. All of its requests go to `to`: `.Internet` is wherever the URL says, and a service binding or
a Durable Object gets every request, whatever its URL is. On top of it goes everything that works with an `http.Client`, such as the client of an API:

```blood
/// A note from another Worker, which the configuration binds to `API`.
priv fn note(id: str) -> Note needs { workers.Live } fails { http.ClientError } {
    provide { workers.http.Fetch(workers.service_binding("API")), http.Call.FromClient } {
        Notes.Http.Client { base: "http://notes" }.get(id)?
    }
}

/// The news, wherever they have moved to.
priv fn news() -> str needs { workers.Live } fails { http.ClientError } {
    provide { workers.http.Fetch(.Internet), http.Client.Redirects(http.RedirectConfig {}) } {
        std.text.from_utf8_lossy(http.Client.execute(.get("https://example.com/news"))?.body)
    }
}
```

- Of the timeouts that a request has, only `total_ms` counts. It is 60 seconds unless you change it, and includes the body.
- `http.Client.execute_all` sends as many requests at once as you tell it to, or 256 when you say 0. Cloudflare has at most six of them wait for a
  response at a time, and the time that the others wait for their turn counts too.
- Bodies in gzip and Brotli arrive decompressed, without the headers `content-encoding` and `content-length`. `http.Client.Decompress` takes care of
  other encodings.

## Good to know

- The whole body of a request is in memory before the app or the exchange gets it. It can have 1 MiB, or what its route allows with `max_body`, as in
  `@http.post(path: "/files", max_body: 10_000_000)`. A longer one is refused with status 413.
- The settings of a server, such as `http.ServeOptions`, have no effect here.
- When two routes conflict, every request fails, and the log says why. A test that calls `workers.http.answer` with any request finds that out before
  your clients do.
- The router is made anew for every request, like everything else in a Worker's memory.
