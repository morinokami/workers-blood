# Variables, logs and time

`workers.Live` brings the services of Blood's standard library that a Worker can have. Code that uses them doesn't know that it is in a Worker.

## Variables and secrets

The Worker's variables are environment variables. In `cloudflare.config.ts` they are next to the bindings, in `env`:

```ts
env: { GREETING: bindings.text("hi"), LIMITS: bindings.json({ size: 3 }) },
```

With this, `std.sys.Env.var("GREETING")` is `"hi"`. A variable that isn't text in the configuration comes as JSON:

```blood
@derive(Copy, std.Json)
priv struct Limits { size: u64 = 100 }

/// `LIMITS` of the configuration, or the usual limits when there is none.
priv fn limits() -> Limits needs { std.sys.Env } fails { std.json.Bad } {
    match std.sys.Env.var("LIMITS") {
        .Some(json) => std.json.decode(json)?
        .None => .{}
    }
}
```

Read variables in the handlers, and not in `main` before them. The build runs `main` too, without any variables, to see which events it handles.

Secrets are environment variables too. Where the Worker runs decides how you set them:

| Where                                           | How                                                                                                       |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| On your computer                                | In a file called `.dev.vars`, with a line such as `RATES_KEY=abc` for each                                |
| On Cloudflare, with the first deployment        | `npx cf deploy --secrets-file <file>`, with JSON such as `{ "RATES_KEY": "abc" }` in the file             |
| On Cloudflare, when the Worker is there already | `npx cf workers secrets update RATES_KEY --worker my-worker --type secret_text`, which asks for the value |

- `.dev.vars` doesn't belong in Git. `cf dev` reads it only when it starts.
- You need the file for `--secrets-file` only once, because later deployments keep the secrets. It can also have lines like those in `.dev.vars`. In such a line, a `$` has to be
  `\$`, because `cf deploy` takes `$word` for a variable. And when your shell has a variable with the name of the secret, that one is uploaded instead, even if it is empty.
- The configuration doesn't have to name the secrets. If it names one, with `RATES_KEY: bindings.secret()`, `cf dev` hands out only those that it names, and `cf deploy` fails
  while one of them isn't on Cloudflare. The [test server](testing.md#in-the-real-runtime) hands out a secret only when the configuration names it.

The program reads a secret like every variable:

```blood
@derive(std.Json)
priv struct Rates { usd: str }

priv fn rates() -> Rates needs { workers.Fetch, workers.Streams, std.sys.Env } fails { workers.Error } {
    let .Some(key) = std.sys.Env.var("RATES_KEY") else { fail workers.Error { message: "RATES_KEY isn't set" } }
    let request = workers.Request.get("https://api.example.com/rates").with_header("authorization", "Bearer $key")
    workers.fetch(request)?.body.json()?
}
```

A secret of the account's [Secrets Store](https://developers.cloudflare.com/secrets-store/) is a binding, and not an environment variable. `workers.secret("NAME")` reads it, and
fails when there is none. It reads the Worker's own secrets too. A test gives such a secret with a layer of `workers.Platform`, as the page about
[requests](requests.md#where-the-client-is) shows for the client's city.

`std.sys.Env.Fixed` has the variables of your choice in a test:

```blood
test "has the usual limits unless the configuration says otherwise" {
    provide { std.sys.Env.Empty } { assert limits()?.size == 100 }
    provide { std.sys.Env.Fixed(std.sys.EnvMap.from([("LIMITS", r#"{"size":3}"#)])?) } { assert limits()?.size == 3 }
}
```

## Logs

`std.Log.debug`, `info`, `warn` and `error` write to the Worker's log, which `cf dev`, `npx cf observability tail --worker my-worker` and the
[Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/) show. The last two need `observability: { enabled: true }` in the configuration, as a new
project has it, and don't work in a [temporary account](deploying.md#without-an-account). A message can have fields:

```blood
        std.Log.warn("no rates", [.Int("attempt", attempt), .Str("why", failure.message)])
```

It arrives as an object, `{ message: 'no rates', fields: { attempt: 1, why: '…' } }`, so you can search the logs for `fields.attempt`. A message without fields arrives as text.

The fields only borrow their text. When you put a value into a text, as in `"order $id"`, give the text a name with `let` first, and give that name to `.Str`.

What a program prints goes to the log too. When a handler fails, the log has the failure without your doing anything.

## Traces

A [trace](https://developers.cloudflare.com/workers/observability/traces/) shows what the Worker did for one event, and how long each request to another server and each call of
a binding took. `std.Log.with_span` puts those that belong together under a name of your own:

```blood
/// Stores the rates of a day.
priv fn refresh(day: str) needs { workers.Live } fails { workers.Error } {
    std.Log.with_span("refresh", [.Str("day", day)]) {
        let found = patient_rates()?
        RATES.put_json(day, found)?
    }?
}
```

In the trace, all requests for the rates and the call of KV are inside `refresh` then, and so is what `patient_rates` logs. The fields are attributes of the span. Spans can
be inside each other, and work in Durable Objects too. One that fails is marked as an error, which Cloudflare's dashboard
[doesn't show yet](https://developers.cloudflare.com/workers/observability/traces/custom-spans/#spansetstatusstatus).

`cf dev` always keeps traces, and shows them at `http://localhost:8787/cdn-cgi/local/explorer`. Your own spans are among them if the project has version 4.159.0 of `wrangler` or
a later one. On Cloudflare, traces need `observability: { enabled: true, traces: { enabled: true } }` in the configuration. Where nothing is traced, `with_span` just does what is
inside. Don't make a `traceparent` header for other servers from the `context()` of a span: it
[doesn't say](https://developers.cloudflare.com/workers/observability/traces/custom-spans/#spanspancontext) whether Cloudflare keeps the trace.

## Time and random bytes

`std.sys.Clock.wall()` tells the time, and `std.time.sleep` waits. While one event sleeps, the Worker handles others:

```blood
/// Tries three times, and waits longer each time.
priv fn patient_rates() -> Rates needs { workers.Fetch, workers.Streams, std.sys.Env, std.sys.Clock, std.Log } fails { workers.Error } {
    for attempt in 1i64..3 {
        let failure = match try rates() {
            .Ok(found) => return found
            .Err(e) => e
        }
        std.Log.warn("no rates", [.Int("attempt", attempt), .Str("why", failure.message)])
        std.time.sleep(std.time.seconds(attempt))
    }
    rates()?
}
```

On Cloudflare the clock [stands still while a Worker computes](https://developers.cloudflare.com/workers/runtime-apis/performance/), and goes on when it has waited for something.
So it can measure how long a request to another server takes, but not how long your own code does.

Random bytes are good enough for secrets:

```blood
/// Something that nobody can guess, such as the name of a session.
priv fn token() -> str needs { std.sys.Random } fails { workers.Error } {
    let bytes = std.sys.Random.bytes(16) catch { _ => fail workers.Error { message: "there are no random bytes" } }
    std.enc.hex_str(bytes)
}
```
