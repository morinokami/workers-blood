# Schedules, entrypoints and Durable Objects

A Worker can do more than answer HTTP requests. Everything it handles is listed in `main`, next to `workers.on_fetch`.

## Cron triggers

`workers.on_scheduled` runs at the times that `cloudflare.config.ts` sets, such as `triggers: [triggers.scheduled({ schedule: "0 * * * *" })]` for every hour:

```blood
priv fn tick(event: workers.Scheduled) needs { std.Log } fails { workers.Error } {
    std.Log.info("tick", [.Str("cron", event.cron), .Str("time", std.time.format_rfc3339(event.scheduled_time))])
}
```

```blood
workers.on_scheduled { event => try tick(event) }
```

The hours of a schedule are in UTC. With several schedules, `event.cron` says which one it is. `cf dev` runs none of them by itself. This runs the one for every hour:

```bash
curl 'http://localhost:8787/cdn-cgi/local/scheduled?cron=0+*+*+*+*'
```

For work in several steps, a schedule can [create an instance of a workflow](workflows.md#starting-on-a-schedule) instead, on Cloudflare's paid plan.

## Tail Workers

A [tail Worker](https://developers.cloudflare.com/workers/observability/logs/tail-workers/) hears of the requests, logs and exceptions of others, after they are over.
Those name it in their configuration, as in `tailConsumers: [{ worker: "alerts" }]`. `workers.on_tail` gets a list of what happened:

```blood
priv fn alert(traces: [workers.Trace]) needs { workers.Fetch } fails { workers.Error } {
    for trace in traces {
        for failure in trace.exceptions {
            let text = "${trace.script_name ?? "a Worker"} failed: ${failure.message}"
            let _ = workers.fetch(.post("https://alerts.example.com", .Text(text)))?
        }
    }
}
```

The exceptions include what a handler failed with after it had [answered](requests.md#work-after-the-response-waituntil). `cf dev` leaves out what a request failed with before its answer.
To try a tail Worker there, let a schedule fail.

## Service bindings and RPC

A Worker can offer methods to other Workers, over [Workers RPC](https://developers.cloudflare.com/workers/runtime-apis/rpc/). `on_call` adds one that returns
something, and `on_command` one that doesn't:

```blood
workers.on_call("add") { call => try { add(call.arg(0)?, call.arg(1)?) } }
```

Arguments and results are whatever has a JSON form. Reading an argument can fail too, when the caller sent something else, so the braces put it into the `try` as well. That
failure is a `workers.Error`. When the method fails with [an error type of your own](requests.md#failing), this type needs a place for it:

```blood
@derive(Show)
priv enum ShopError { SoldOut, Worker(workers.Error) }

impl workers.Status for ShopError {
    fn status(e: Self) -> u16 { if e is .Worker(error) { error.status } else { 409 } }
}
```

```blood
workers.on_call("reserve") { call => try { reserve(call.arg(0) catch { e => fail ShopError.Worker(e) })? } }
```

One that can't fail has to say so: `{ _ => Result<str, workers.Error>.Ok(version()) }`.

The caller can be written in any language. Its configuration has a service binding, which names the Worker that has the methods:

```ts
env: { MATH: bindings.worker({ worker: "math" }) },
```

In JavaScript, the call is `await env.MATH.add(2, 3)`. In Blood it is:

```blood
priv const MATH: workers.Fetcher = workers.service_binding("MATH")

priv fn sum() -> i64 needs { workers.Fetch } fails { workers.Error } {
    MATH.call("add", [.int(2), .int(3)])?
}
```

Annotate the type of the result, or write `MATH.call<i64>(…)`. `MATH.command(…)` is for methods that return nothing, and `MATH.fetch(req)` sends the other Worker an
HTTP request. None of these goes over the network. `MATH.start_call<i64>(…)`, `MATH.start_command(…)` and `MATH.start_fetch(req)` don't wait for
the other Worker, so that [several calls](concurrency.md) can go on at once.

On Cloudflare, one event can call other Workers
[32 times](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/#limits), and in a [temporary account](deploying.md#without-an-account)
only ten times. `cf dev` has no such limit.

Write arguments as `.int(2)`, `.text("tea")` and `.bool(true)`, and as `.json(order)` for anything with `@derive(std.Json)`. The page about [JavaScript](javascript.md) has
the others.

When a method fails, so does the call, with the same message and the same status. Whether a function runs in this Worker or behind a binding makes no difference to
the client that way: a failure with status 404 is a 404 in both cases. A caller in JavaScript gets an error with a `message` and a `status`. The status only arrives when
the Worker that has the method has a [compatibility date](https://developers.cloudflare.com/workers/configuration/compatibility-dates/) of 2026-04-21 or later. On your
computer, it gets lost between [two `cf dev`](deploying.md#several-workers-in-one-repository), and the 404 becomes a 500. A [test](testing.md#in-the-real-runtime) that runs both
Workers keeps it.

`workers.define_entrypoint("Admin") { admin => … }` groups methods under a name of their own. The service binding `bindings.worker({ worker: "math", exportName: "Admin" })`
leads to them, and one without `exportName` doesn't. The Worker itself can use them without a binding, as `workers.service_binding("Admin")`.

## Durable Objects

A [Durable Object](https://developers.cloudflare.com/durable-objects/) exists once in the world, under its name, and has storage of its own. `define_durable_object` defines a
class of them:

```blood
workers.define_durable_object("Counter") { counter =>
    counter.on_call("increment") { call => try { increment(call.arg(0)?)? } }
    counter.on_alarm { _ => try reset() }
}
```

`cloudflare.config.ts` names the class too, with the kind of storage that its objects have:

```ts
exports: { Counter: exports.durableObject({ storage: "sqlite" }) },
```

If `cf dev` ends with `Class extends value undefined is not a constructor or null`, the configuration names a class that `main` doesn't define.

`workers.durable_objects` finds the objects of the class:

```blood
priv const COUNTERS: workers.DurableObject.Namespace = workers.durable_objects("Counter")

priv fn handle(req: workers.Request) -> workers.Response needs { workers.Fetch } fails { workers.Error } {
    let count: i64 = COUNTERS.get_by_name(req.path()).call("increment", [.int(1)])?
    workers.Response.text("$count")
}
```

A name can be any text, and its object starts to exist when somebody first uses it. `get_by_name(name, location_hint: .Some("weur"))` hints at where in the world that
should be. For an object without a name, `COUNTERS.new_id()?` makes an ID to keep, and `COUNTERS.get_by_id(id)` leads to the object. In a handler of the class,
`workers.durable_object_name()?` and `workers.durable_object_id()?` tell which object it is.

Another Worker needs a binding, which says whose objects they are. There, `workers.durable_objects("COUNTERS")` finds them:

```ts
env: { COUNTERS: bindings.durableObject({ worker: "counters", exportName: "Counter" }) },
```

Besides methods and `on_fetch`, a class can have `on_start`, which runs for up to 30 seconds whenever Cloudflare starts an object, before anything else does.
There are also `on_alarm` for the [alarm](storage.md#alarms), and `on_websocket_message`, `on_websocket_close` and `on_websocket_error` for the clients of
[WebSockets](websockets.md#in-a-durable-object).

**An object has no memory between two events.** Each event runs `main` again. What it should remember goes into its [storage](storage.md), which is fast,
because it is in the same place.

Cloudflare delivers an object's events one at a time, except while one of them waits for something other than storage. So this counts correctly, however
many Workers call it at once: read the number, add one, write it back.
