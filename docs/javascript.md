# Using the rest of JavaScript

Cloudflare has more bindings than this library has functions for. `workers.Js` reaches all of them: it calls JavaScript by
name, and waits when the result is a promise.

```blood
@derive(std.Json)
priv struct Prompt { prompt: str, max_tokens: i64 = 100 }

@derive(std.Json)
priv struct Reply { response: str }

/// Asks a model on Workers AI.
priv fn ask(question: str) -> str needs { workers.Js } fails { workers.Error } {
    let ai = workers.Js.env("AI")?
    let prompt = Prompt { prompt: question.clone() }
    let reply: Reply = ai.call_json("run", [.text("@cf/meta/llama-3.3-70b-instruct-fp8-fast"), .json(prompt)])?
    reply.response
}
```

`workers.Js.env` finds a binding of the configuration. This one is in `cloudflare.config.ts`, and Cloudflare's reference has
[all the others](https://developers.cloudflare.com/cf/projects/cloudflare-config/#declare-bindings):

```ts
env: { AI: bindings.ai({ dev: { remote: true } }) },
```

Workers AI has no version for your computer. So `cf dev` asks Cloudflare, needs a login for that (`npx cf auth login`), and
[costs as much](https://developers.cloudflare.com/workers-ai/configuration/bindings/) as a deployed Worker.

`workers.Js.global` finds something in JavaScript's global scope such as `crypto.subtle`, and `workers.Js.construct` makes an object of a global class.
`workers.Js.request()` is the `Request` that the handler answers, and `workers.Js.context()` its `ctx`. All of them give you a `workers.Js.Ref`, an object that stays in
JavaScript, with these functions:

| Function                            | What it returns                                                          |
| ----------------------------------- | ------------------------------------------------------------------------ |
| `call(name, args)`                  | A `workers.Js.Value`: text, a number, bytes, a list, an object and so on |
| `call_json<T>(name, args)`          | The result, decoded from the JSON that JavaScript makes of it            |
| `call_bytes(name, args)`            | The bytes of a buffer or a string                                        |
| `call_ref(name, args)`              | An object that stays in JavaScript                                       |
| `get`, `get_json`, `get_ref`, `set` | The same for a property                                                  |
| `start(name, args)`                 | A promise, for several calls at once                                     |

`call` returns the value as it is. The `call<T>` of [another Worker](classes.md#methods-that-other-workers-call) decodes it, like `call_json<T>` here.

A name can be a path, such as `crypto.subtle.digest`. Arguments are values: `.text(…)`, `.int(…)`, `.number(…)`, `.bool(…)`, `.timestamp(…)`, and `.json(…)` for anything with
`@derive(std.Json)`. `.Bytes(…)`, `.List(…)`, `.Object(…)` and `.Ref(…)` take a value that is there already.

## Several calls at once

`start` doesn't wait. Start everything first, and wait for the results after that:

```blood
/// Asks several questions at once.
priv fn ask_all(questions: [str]) -> Vec<str> needs { workers.Js } fails { workers.Error } {
    let ai = workers.Js.env("AI")?
    let replies = [
        ai.start("run", [.text("@cf/meta/llama-3.3-70b-instruct-fp8-fast"), .json(Prompt { prompt: question.clone() })])?
        for question in questions
    ]
    [move reply.wait_json<Reply>()?.response for reply in replies]
}
```

In a [transaction](storage.md#all-or-nothing) of a Durable Object, only wait for what you started inside. Anything else can't arrive until the transaction is over, and after
30 seconds the handler fails.

For KV, Durable Objects and other Workers, there are [functions that know the type of the result](concurrency.md).

## More examples

A [rate limit](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/):

```blood
@derive(Copy, std.Json)
priv struct Verdict { success: bool }

/// Whether `who` may go on, according to the rate limit that the configuration sets.
priv fn may_go_on(who: str) -> bool needs { workers.Js } fails { workers.Error } {
    let limiter = workers.Js.env("LIMITER")?
    let verdict: Verdict = limiter.call_json("limit", [.Object([("key", .text(who))])])?
    verdict.success
}
```

[Analytics Engine](https://developers.cloudflare.com/analytics/analytics-engine/):

```blood
/// Records a visit in Analytics Engine.
priv fn record(path: str, ms: f64) needs { workers.Js } fails { workers.Error } {
    let point: workers.Js.Value = .Object([
        ("indexes", .List([.text(path)]))
        ("doubles", .List([.number(ms)]))
    ])
    let _ = workers.Js.env("VISITS")?.call("writeDataPoint", [point])?
}
```

## Streams

A stream can cross too. `workers.Stream.from_js` makes a body of a `ReadableStream`, or of any object that has a `body`:

```blood
/// Answers with what the model says, word by word.
priv fn tell(question: str) -> workers.Response needs { workers.Js } fails { workers.Error } {
    let ai = workers.Js.env("AI")?
    let prompt: workers.Js.Value = .Object([("prompt", .text(question)), ("stream", .bool(true))])
    let words = ai.call_ref("run", [.text("@cf/meta/llama-3.3-70b-instruct-fp8-fast"), prompt])?
    workers.Response { body: .Stream(.from_js(words)) }.with_header("content-type", "text/event-stream")
}
```

`into_js` is the other direction, for functions that take one. What flows through doesn't have to come to Blood:

```blood
/// Compresses a stream while it passes through.
priv fn zipped(stream: workers.Stream) -> workers.Stream needs { workers.Js } fails { workers.Error } {
    let gzip = workers.Js.construct("CompressionStream", [.text("gzip")])?
    let readable = stream.into_js()?.call_ref("pipeThrough", [.Ref(gzip)])?
    workers.Stream.from_js(readable)
}
```

## Keeping something between events

Blood starts anew for every event, but JavaScript's global variables stay for as long as Cloudflare keeps the Worker around. That is a good place for something that
takes time to get and is the same for everybody:

```blood
/// The settings, which are read from KV once and then stay in JavaScript for the events to come.
priv fn settings() -> Settings needs { workers.Js, workers.Kv } fails { workers.Error } {
    let isolate = workers.Js.global("globalThis")?
    if isolate.get_json<Option<Settings>>("settings")? is .Some(settings) { return settings }
    let settings = CONFIG.get_json<Settings>("settings")? ?? .{}
    isolate.set("settings", .json(settings))?
    settings
}
```

Cloudflare runs a Worker in many places at once, and stops it whenever it likes. So this is a cache and nothing more. It never looks into KV again either: after a change there,
a Worker that is running keeps the old settings until Cloudflare stops it. If that takes too long for you, store the time with them, and read them again after a while.

## Good to know

- An object is good for the event that is being handled. The next event has none of them.
- When JavaScript throws, the call fails with a `workers.Error` that has the error's name and message.
- Where JavaScript has `null` or `undefined`, `call_ref`, `call_bytes` and `get_ref` fail. `call_json` and `get_json` give you a `.None` when you ask for an `Option`.
- JavaScript can't call back into Blood, so there is no way to pass a callback. Put what needs one into a
  [Worker in JavaScript](existing-projects.md#a-front-end-or-a-worker-in-javascript), and [call its methods](classes.md#methods-that-other-workers-call). In this library, such
  functions have [code of their own](how-it-works.md#callbacks).
- Whole numbers past 2^53 lose digits in a `.Number(…)`, as they do in JavaScript. In JSON they stay exact, and a `BigInt` of JavaScript is one there.
- In a test there is no JavaScript, and every call fails. Put these calls behind a service of your own to replace them there. See
  [testing](testing.md).
