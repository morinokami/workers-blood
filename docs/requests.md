# Requests and responses

If you know the JavaScript API, [another page](from-javascript.md#requests) has its calls and these side by side.

## Answering

`workers.on_fetch` takes the function that answers HTTP requests. It gets a `workers.Request` and returns a `workers.Response`:

```blood
priv fn handle(req: workers.Request) -> workers.Response needs { workers.Streams } fails { workers.Error } {
    match (req.method, req.path()) {
        (.Get, "/") => .html("<h1>Notes</h1>")
        (.Post, "/notes") => {
            let note: Note = req.json()?
            workers.Response.json(note, status: 201)
        }
        _ => .empty(404)
    }
}

pub fn main() {
    provide { workers.Live } {
        workers.on_fetch { req => try handle(req) }
    }
}
```

- `req.method`, `req.url`, `req.path()`, `req.query("page")` and `req.header("accept")` say what the client wants. The path is still
  percent-encoded, but `..` is resolved: `/a/%2e%2e/b` arrives as `/b`. Query parameters are decoded.
- `req.json<T>()` decodes the body into anything with `@derive(std.Json)`, `req.form()` gives the fields of an [HTML form](#forms), and `req.body` has `text()`,
  `bytes()` and `each_chunk`. A body can be [read once](#a-body-that-you-need-twice).
- `Response.text`, `html`, `json`, `bytes`, `redirect` and `empty` make a response. The first four take another status than 200 at the end:
  `.text("no such note\n", status: 404)`. `with_header` sets a header, `with_added_header` adds another one with the same name, and `with_status` changes the
  status of a response that is there already. A list that stands in the call needs its type: `workers.Response.json<Vec<str>>(["a", "b"])`.

`.html(…)` is short for `workers.Response.html(…)`. It works wherever Blood knows that a response has to be there: as the result of a function or an arm of a `match`, after
`return`, or as an argument. Two places need the full name: in front of a call such as `.with_header(…)`, and in the closure of `on_fetch`, which could also return a `Result`.
On a line of its own below other code, write `return .html(…)`, because Blood takes a line that starts with a dot for the continuation of the line above.

For more than a few paths, and for paths with an ID in them, there is a [router](routing.md). Its `get` also answers HEAD requests, which the `match` above doesn't.
The same page is about cookies.

`req.path()` is a view: it shows a part of the request instead of copying it. Pass it on as it is. To keep it, in a struct for example, write `req.path().to_owned()`. When a
function of yours takes a `str` called `id` and keeps it, it should keep `"$id"`, which is a copy, and not `id.clone()`. The clone of a view is still a view, so Blood would
refuse to call the function with `req.path()`.

## Failing

A handler can fail, and `try` hands the failure to `on_fetch`. A `workers.Error` has a status:

```blood
priv fn find(id: str) -> Note needs { workers.Kv } fails { workers.Error } {
    NOTES.get_json<Note>(id)? ?? fail workers.Error { status: 404, message: "there is no note called $id" }
}
```

Below 500, the client gets the status and the message. That is meant for mistakes of the client: a body that isn't the expected JSON fails with
400 by itself.

From 500 on, which is what an error has unless you say otherwise, the client gets Cloudflare's error page with status 500, whatever the number is, and learns nothing
about the cause. The message goes to the Worker's logs, and the request counts as an error in its metrics. `cf dev` shows you the message instead of that page. To
tell the client to come back later, return a response with status 503 rather than failing with one.

For errors of your own, implement `workers.Status`, and `on_fetch` takes them too:

```blood
@derive(Show)
priv enum ShopError { SoldOut, Payment(str) }

impl workers.Status for ShopError {
    fn status(e: Self) -> u16 { if e is .SoldOut { 409 } else { 500 } }
}
```

`try` takes a function that fails in one way. When yours can fail with a `workers.Error` and something else, `catch` the rest first:

```blood
priv fn answer(req: workers.Request) -> workers.Response needs { workers.Kv } fails { workers.Error } {
    buy(req) catch {
        ShopError.SoldOut => .text("Come back tomorrow\n", status: 409)
        ShopError.Payment(reason) => fail workers.Error { message: "the payment failed: $reason" }
        _ => ?
    }
}
```

## Forms

`req.form()` gives the fields of an HTML form, in order:

```blood
/// Takes a note from a `<form method="post">`.
priv fn from_form(req: workers.Request) -> workers.Response needs { workers.Kv, workers.Streams } fails { workers.Error } {
    let form = req.form()?
    let note = Note { title: form.get("title") ?? "" }
    NOTES.put_json(note.title, note)?
    workers.Response.redirect("/notes", 303)
}
```

A form with files comes in another format, `multipart/form-data`, and `req.form()` fails with 415. JavaScript can read those, and
[`workers.Js.request()`](javascript.md) is the request there:

```blood
/// The file that a form has in its field `photo`.
priv fn photo() -> Vec<u8> needs { workers.Js } fails { workers.Error } {
    let form = workers.Js.request()?.call_ref("formData")?
    form.call_ref("get", [.text("photo")])?.call_bytes("arrayBuffer")?
}
```

## A body that you need twice

A body arrives once, and whoever reads it uses it up. A `clone()` of the request or the response doesn't help, because it leads to the same body. In a test it can be read
again and again, but a Worker fails the second time. So keep what you read, for example to check a signature before you trust the rest:

```blood
/// Takes a note from a server that signs what it sends, with a secret that only the two know.
priv fn from_server(req: workers.Request, secret: str) -> workers.Response needs { workers.Kv, workers.Streams } fails { workers.Error } {
    let bytes = req.bytes()?
    let signature = std.enc.hex_32(std.crypto.hmac_sha256(secret, bytes))
    if !std.crypto.ct_eq(signature, req.header("x-signature") ?? "") {
        fail workers.Error { status: 401, message: "the signature is wrong" }
    }
    let read = workers.Request { body: .Bytes(bytes), ..req.clone() }
    let note: Note = read.json()?
    NOTES.put_json(note.title, note)?
    workers.Response.empty(204)
}
```

`tee` makes two of a body that has to go to two places. What only one of them has read so far waits in memory, and that is all of it when the other one comes afterwards.
[`workers.send`](#work-after-the-response-waituntil) doesn't wait for the client, so here both read at the same time:

```blood
/// Answers with a file of another server, and keeps a copy of it.
priv fn mirror(path: str) -> workers.Response needs { workers.Fetch, workers.Kv, workers.Streams } fails { workers.Error } {
    let file = workers.fetch(.get("https://files.example.com/$path"))?
    if !file.is_ok() { return file }
    let (one, other) = file.body.tee()?
    let answer = workers.send(workers.Response { body: one, ..file })?
    COPIES.put_body(path, other)?
    answer
}
```

`COPIES` is a namespace of [Workers KV](kv.md), which takes up to 25 MiB. [R2](r2.md#good-to-know) takes larger files, but only when their length is known beforehand. It
isn't when the other server compresses a file, or sends it without a `content-length`. Then there is no copy, and only the log says so, because the client has its answer
already.

## Streaming

`workers.stream` answers with a body that you write piece by piece. The client gets each piece right away, except that Cloudflare collects the first kilobyte of an HTML page
before it sends anything. `write` waits when the client can't keep up, and fails when it is gone:

```blood
priv fn count() -> workers.Response needs { workers.Streams, std.sys.Clock } fails { workers.Error } {
    workers.stream(.text("")) { out =>
        for i in 0..10 {
            out.write("$i\n")?
            std.time.sleep(std.time.seconds(1))
        }
    }?
}
```

The response that you pass to `workers.stream` only gives the status and the headers. Its body isn't sent: everything that the client should get goes through `write`. The
answer begins before the first piece, so do what can fail before `workers.stream`, when the client can still get an error.

When the handler fails later, the response ends there. With `cf dev` it breaks off, but on Cloudflare it looks whole to a client on the internet. Only one that expects a certain
number of bytes notices. When you know the number, say so: `workers.stream(.text(""), length: .Some(5_000))`. Otherwise, end with something that the client can look for, such as
a last line.

A handler that has nothing to say for a long time can write `""` now and then. The client gets nothing, but if it has left, this fails. In a Durable Object, that is
the only way to find out, and an object can't sleep as long as a handler goes on.

A body that comes from somewhere else, such as a file in R2 or the response of another server, needs none of this. Put it in the response, and it
goes to the client without passing through your program: `workers.Response { body: upstream.body, ..upstream }`.

When a response has the header `content-encoding: gzip`, the runtime compresses the body on its way out, so give it the plain text or bytes. A body that is compressed already
would be compressed twice. Keep such a file in [R2](r2.md#good-to-know), with its `content_encoding`, and `respond` sends it as it is.

## Work after the response (`waitUntil`)

`workers.send` answers the client right away, and the handler goes on. Cloudflare gives it up to 30 more seconds:

```blood
priv fn visit(req: workers.Request) -> workers.Response needs { workers.Kv, workers.Streams } fails { workers.Error } {
    let answer = workers.send(.text("Welcome!"))?
    VISITS.put(req.path(), "seen")?
    answer
}
```

This is what `ctx.waitUntil` is for in JavaScript. A handler that isn't done by then ends where it waits, and the log says so. When it fails, nobody but the log hears of
that. So work that must not get lost belongs in a [queue](queues.md).

## Sending requests

```blood
@derive(std.Json)
priv struct Rates { usd: str, jpy: str }

priv fn rates() -> Rates needs { workers.Fetch, workers.Streams } fails { workers.Error } {
    let request = workers.Request.get("https://api.example.com/rates").with_header("accept", "application/json")
    let response = workers.fetch(request, timeout: .Some(std.time.seconds(5)))?
    if !response.is_ok() { fail workers.Error { message: "the rates answered ${response.status}" } }
    response.body.json()?
}
```

What a response contains is in its `body`, which has `json<T>()`, `text()` and `bytes()` like the one of a request. `Response.json(value)` makes a response instead.

`workers.Request.post(url).with_json(value)` sends JSON, `.with_form(form)` a form, and `workers.Request.put(url, body)` anything else. For a request to another Worker of yours, a
[service binding](classes.md#service-bindings-and-rpc) has a `fetch` of its own.

The option `cf` is for [settings of Cloudflare's network](https://developers.cloudflare.com/workers/runtime-apis/request/#the-cf-property-requestinitcfproperties), such as how long
it keeps the response: `workers.fetch(.get(url), cf: .Object([("cacheTtl", .int(300))]))`.

`workers.fetch` fails when there is no response at all. A response with status 500 is a response. When Cloudflare doesn't find the server, it answers with status 530 itself. In
`cf dev`, `workers.fetch` fails then. If you don't read the body of a response, `response.body.cancel()` frees the memory that it takes. Without that, it stays there until the
handler is done.

It follows redirects, except when it sends on the request of a client: then the client gets the redirect, as it would without the Worker in between.
`redirect: .Some(.Follow)`, `.Some(.Manual)` and `.Some(.Error)` decide it for one call. To send a client's request to another address, write
`workers.Request { url, ..req.clone() }`. That keeps the method, the headers, the body and what Cloudflare knows about the client. The query belongs to the `url`, as in
`"https://origin.example.com${req.path()}?${req.query_string()}"`.

One request after the other takes the sum of their times. `workers.fetch_all` sends them all at once and waits for the slowest. The results
are in the order of the requests, and each can be a failure of its own:

```blood
priv fn titles(ids: [str]) -> Vec<str> needs { workers.Fetch, workers.Streams } fails { workers.Error } {
    let requests = [workers.Request.get("https://api.example.com/notes/$id") for id in ids]
    [move response.body.json<Note>()?.title for result in workers.fetch_all(requests) if result is .Ok(response)]
}
```

`workers.start_fetch` sends one request and doesn't wait for the response, so that [something else can go on](concurrency.md), such as reading from KV. It is also for several
requests that need different options, or when you want to read the first response before the last one is there.

With more than six requests on their way, this library may read bodies into memory while it waits for other responses, up to 96 MB in all.
[Cloudflare would hold those back otherwise](limits.md#concurrency).

## Static files

Cloudflare serves [the files of a folder](https://developers.cloudflare.com/workers/static-assets/) without asking the Worker, if `wrangler.config.ts` names the folder in a line
of its own, after `build: { … },`:

```ts
assetsDirectory: "public",
```

The folder has to exist when the build starts, even if the build puts the files there. A `cf dev` that is running finds new files there only after its next build. Only paths
without a file reach the Worker then. `cloudflare.config.ts` can change that:

```ts
env: { ASSETS: bindings.assets() },
assets: { runWorkerFirst: true },
```

Now all requests reach the Worker, and it passes on what it likes:

```blood
        _ => workers.service_binding("ASSETS").fetch(req)?
```

## Where the client is

`workers.cf_properties` reads [what Cloudflare knows about the request](https://developers.cloudflare.com/workers/runtime-apis/request/#incomingrequestcfproperties).
Name the fields that you want:

```blood
@derive(std.Json)
priv struct Place { country: Option<str> = .None, city: Option<str> = .None }

priv fn greet() -> workers.Response needs { workers.Platform } fails { workers.Error } {
    let place: Place = workers.cf_properties()?
    workers.Response.text("Hello to ${place.city ?? "wherever you are"}!")
}
```

In a test nothing is known about the client, unless you provide a layer of `workers.Platform` that says something:

```blood
/// The client is in Kyoto.
priv layer InKyoto: workers.Platform {
    fn cf_properties() -> str fails { workers.Error } { r#"{"country":"JP","city":"Kyoto"}"# }
}

test "greets people where they are" {
    provide { workers.Memory } {
        assert greet()?.body == .Text("Hello to wherever you are!")
        provide { InKyoto } { assert greet()?.body == .Text("Hello to Kyoto!") }
    }
}
```
