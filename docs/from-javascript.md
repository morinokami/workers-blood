# If you know the JavaScript API

This library has the names of [Cloudflare's JavaScript API](https://developers.cloudflare.com/workers/runtime-apis/) in Blood's spelling, so `getWithMetadata` is
`get_with_metadata`. This page has what works differently, and then the calls side by side, for each product.

## What works differently

A Worker that reads a note from KV, and remembers which one was read last:

```js
export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    const note = await env.NOTES.get(pathname, "json");
    if (note === null) return new Response("There is no such note", { status: 404 });
    ctx.waitUntil(env.NOTES.put("last", pathname, { expirationTtl: 60 }));
    return Response.json(note);
  },
};
```

The same in Blood:

```blood
priv const NOTES: workers.Kv.Namespace = workers.kv("NOTES")

@derive(std.Json)
priv struct Note { title: str, done: bool = false }

priv fn handle(req: workers.Request) -> workers.Response needs { workers.Kv, workers.Streams } fails { workers.Error } {
    let note = NOTES.get_json<Note>(req.path())? ?? return .text("There is no such note", status: 404)
    let answer = workers.send(.json(note))?
    NOTES.put("last", req.path(), ttl: .Some(std.time.seconds(60)))?
    answer
}

pub fn main() {
    provide { workers.Live } {
        workers.on_fetch { req => try handle(req) }
    }
}
```

- **There is no `await`.** `NOTES.get_json` returns the value. `?` hands a failure on to the caller, which an exception does by itself. For
  [several things at once](concurrency.md), there are functions such as `start_get`.
- **There is no `env` and no `ctx`.** A binding is a constant that every function can use, and `needs` says which services a function uses.
- **Options stand at the end of the call**, by their names. One that is an `Option`, such as `ttl`, takes a `.Some(…)`. Any other, such as `status`, takes the value itself.
- **What can be missing is an `Option`**, and not `null` or `undefined`. `??` says what to do when it is missing.
- **Times have types.** `std.time.seconds(60)` is a `std.time.Duration`, and a point in time is a `std.time.Timestamp`.
- **JSON has a type.** `get_json<Note>` fails when there is something else.
- **Nothing stays in memory** from one event to the next. What is worth keeping can [stay in JavaScript](javascript.md#keeping-something-between-events).

## The Worker itself

| In JavaScript                                                               | In Blood                                                                                                                    |
| --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `export default { fetch }`                                                  | `workers.on_fetch { req => try handle(req) }` in `main`                                                                     |
| `scheduled(controller)`, `controller.scheduledTime`                         | `workers.on_scheduled { event => … }`, `event.scheduled_time`                                                               |
| `queue(batch)`                                                              | `workers.on_queue { batch => … }`                                                                                           |
| `email(message)`                                                            | `workers.on_email { message => … }`                                                                                         |
| `tail(events)`                                                              | `workers.on_tail { traces => … }`                                                                                           |
| `export default class extends WorkerEntrypoint`                             | `workers.on_call("count") { call => … }` for each method, or `workers.on_command("reset") { _ => … }` if it returns nothing |
| `export class Admin extends WorkerEntrypoint`                               | `workers.define_entrypoint("Admin") { admin => … }`                                                                         |
| `class … extends DurableObject`                                             | `workers.define_durable_object("Room") { room => … }`                                                                       |
| `class … extends WorkflowEntrypoint`                                        | `workers.define_workflow("Signup") { run => … }`                                                                            |
| `env.GREETING`                                                              | `std.sys.Env.var("GREETING")`                                                                                               |
| `env.API_KEY`, `await env.API_KEY.get()`                                    | `workers.secret("API_KEY")?`                                                                                                |
| `env.NOTES` and other bindings                                              | `workers.kv("NOTES")`, `workers.r2("FILES")`, `workers.queue("ORDERS")` and so on, as a constant                            |
| `env.AI` and others that [this library has no functions for](javascript.md) | `workers.Js.env("AI")?.call_json("run", [.text(model), .json(input)])?`                                                     |
| `ctx.waitUntil(work())`                                                     | `workers.send(.json(note))?`, and [then the work](requests.md#work-after-the-response-waituntil)                            |
| `ctx.props` and the rest of `ctx`                                           | `workers.Js.context().get("props")?`                                                                                        |

## Requests

| In JavaScript                                      | In Blood                                                                           |
| -------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `request.method === "POST"`                        | `req.method == .Post`                                                              |
| `new URL(request.url).pathname`                    | `req.path()`                                                                       |
| `url.searchParams.get("page")`                     | `req.query("page")`                                                                |
| `url.search`                                       | `req.query_string()`, without the `?`                                              |
| `request.headers.get("accept")`                    | `req.header("accept")`                                                             |
| `await request.json()`, `text()`, `arrayBuffer()`  | `req.json<Order>()?`, `req.text()?`, `req.bytes()?`                                |
| `(await request.formData()).get("name")`           | `req.form()?.get("name")`. For files, see [forms](requests.md#forms)               |
| `request.cf.city`                                  | `workers.cf_properties<Place>()?.city`                                             |
| `request.clone()`, to read the body twice          | `req.body.tee()?`, or [keep what you read](requests.md#a-body-that-you-need-twice) |
| `new Request(url, { method: "POST", body: text })` | `workers.Request.post(url, .Text(text))`, which sets no `content-type`             |
| `new Request(url, request)`                        | `workers.Request { url, ..req.clone() }`                                           |

## Responses

| In JavaScript                                                  | In Blood                                                                 |
| -------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `new Response("Not found", { status: 404 })`                   | `.text("Not found", status: 404)`                                        |
| the same with the type `text/html`                             | `.html(page)`                                                            |
| the same with bytes                                            | `.bytes(bytes, "image/png")`                                             |
| `Response.json(order, { status: 201 })`                        | `.json(order, status: 201)`                                              |
| `new Response(null, { status: 204 })`                          | `.empty(204)`                                                            |
| `Response.redirect(url, 301)`                                  | `.redirect(url, 301)`                                                    |
| `headers: { "cache-control": "max-age=60" }`                   | `workers.Response.html(page).with_header("cache-control", "max-age=60")` |
| `headers: { "set-cookie": … }`                                 | `workers.Response.redirect("/").with_cookie("session", id)`              |
| `new Response(response.body, response)`, to change its headers | `response.with_header("x-frame-options", "DENY")`                        |
| `new ReadableStream(…)`, `new TransformStream()`               | `workers.stream(.text("")) { out => out.write("line\n")? }?`             |

## Other servers and Workers

| In JavaScript                                                   | In Blood                                                                                                            |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `await fetch(url)`                                              | `workers.fetch(.get(url))?`                                                                                         |
| `response.ok`, `response.headers.get("etag")`                   | `response.is_ok()`, `response.header("etag")`                                                                       |
| `await response.json()`, `text()`, `arrayBuffer()`              | `response.body.json<Order>()?`, `response.body.text()?`, `response.body.bytes()?`                                   |
| `{ method: "POST", body: JSON.stringify(order) }`               | `workers.Request.post(url).with_json(order)`                                                                        |
| `body: new URLSearchParams(…)`                                  | `workers.Request.post(url).with_form(.from_pairs([("grant_type", "refresh_token")]))`                               |
| `headers: { authorization: … }`                                 | `workers.Request.get(url).with_header("authorization", "Bearer $key")`                                              |
| `signal: AbortSignal.timeout(5000)`                             | `timeout: .Some(std.time.seconds(5))`                                                                               |
| `redirect: "manual"`                                            | `redirect: .Some(.Manual)`                                                                                          |
| `cf: { cacheTtl: 300 }`                                         | `cf: .Object([("cacheTtl", .int(300))])`                                                                            |
| `const rates = fetch(url)`, and later `await rates`             | `let rates = workers.start_fetch(.get(url))`, and later `rates.wait()?`                                             |
| `await Promise.all([fetch(a), fetch(b)])`                       | `workers.fetch_all([.get(a), .get(b)])`, which returns a `Result` for each                                          |
| `env.ASSETS.fetch(request)`                                     | `workers.service_binding("ASSETS").fetch(req)?`                                                                     |
| `await env.OTHER.add(1, 2)`                                     | `OTHER.call<i64>("add", [.int(1), .int(2)])?`                                                                       |
| `await env.OTHER.reset()`, which returns nothing                | `OTHER.command("reset")?`                                                                                           |
| `const count = env.OTHER.count()`, and later `await count`      | `let count = OTHER.start_call<i64>("count")`, and later `count.wait()?`                                             |
| `await Promise.all([…])` for different things                   | `start_call`, `start_get_json` and the like for each of them, and [then `wait`](concurrency.md)                     |
| `new HTMLRewriter().on("a[href]", …)`                           | `workers.rewrite_html(response, ["a[href]"]) { element => … }?`, which [answers the request](html.md) with the page |
| `getAttribute("href")`, `setInnerContent(html, { html: true })` | `element.attribute("href")`, `element.set_inner_content(.Html(html))`                                               |
| `caches.default`, `await caches.open("news")`                   | `workers.cache()`, `workers.cache("news")`                                                                          |
| `cache.match(request)`                                          | `workers.cache().get(req)?`                                                                                         |
| `cache.match`, or else make a response and `cache.put` it       | `workers.cache().respond(req) { … }?`                                                                               |

## KV

| In JavaScript                                                                | In Blood                                                                                                                                         |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `get(key)`, `get(key, "json")`                                               | `NOTES.get(key)?`, `NOTES.get_json<Note>(key)?`                                                                                                  |
| `get(key, "arrayBuffer")`, `get(key, "stream")`                              | `NOTES.get_bytes(key)?`, `NOTES.get_body(key)?`                                                                                                  |
| `getWithMetadata(key)`                                                       | `NOTES.get_with_metadata(key)?`, and then `entry.text()`, `entry.json<Note>()?`, `entry.metadata_json<Player>()?`                                |
| `const note = env.NOTES.get(key, "json")`, and later `await note`            | `let note = NOTES.start_get_json<Note>(key)`, and later `note.wait()?`                                                                           |
| `get([a, b])`, `get([a, b], "json")`, `getWithMetadata([a, b])`              | `NOTES.get_many(keys)?`, `NOTES.get_many_json<Note>(keys)?`, `NOTES.get_many_with_metadata(keys)?`, which return a list in the order of the keys |
| `put(key, text)`, `put(key, JSON.stringify(note))`, `put(key, request.body)` | `NOTES.put(key, text)?`, `NOTES.put_json(key, note)?`, `NOTES.put_body(key, req.body)?`                                                          |
| `expirationTtl: 60`, `expiration`                                            | `ttl: .Some(std.time.seconds(60))`, `expires_at: .Some(at)`                                                                                      |
| `metadata: { author: "Ada" }`                                                | `metadata: .Object([("author", .text("Ada"))])`, or `.json(…)` with a struct                                                                     |
| `list({ prefix: "user:" })`, `list_complete`                                 | `NOTES.list(prefix: "user:")?`, `page.cursor is .None`                                                                                           |

## R2

| In JavaScript                                                       | In Blood                                                                                              |
| ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `put(key, body, { httpMetadata: { contentType }, customMetadata })` | `FILES.put(key, req.body, content_type: .Some("image/png"), custom: [("by", "Ada")])?`                |
| `put` with `onlyIf: { etagDoesNotMatch: "*" }`                      | `FILES.put_if(key, req.body, etag_does_not_match: .Some("*"))?`                                       |
| `get` with `range: { offset: 0, length: 100 }`                      | `FILES.get(key, range: .Some(.From { offset: 0, length: .Some(100) }))?`                              |
| `writeHttpMetadata`, `httpEtag` and the conditions of the client    | `FILES.respond(req, key)?`, or `object.http_etag()` by hand                                           |
| `delete([a, b])`                                                    | `FILES.delete_many(keys)?`                                                                            |
| `list({ prefix, delimiter })`, `delimitedPrefixes`, `truncated`     | `FILES.list(prefix: "photos/", delimiter: "/")?`, `page.prefixes`, `page.cursor`                      |
| `createMultipartUpload`, `uploadPart`, `complete`                   | `FILES.create_multipart_upload(key)?`, `upload.upload_part(1, req.body)?`, `upload.complete([part])?` |

## SQL

| In JavaScript                                                  | In Blood                                                                                                    |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `env.NOTES` of D1, `ctx.storage.sql`                           | `workers.sql.D1("NOTES")`, `workers.sql.Storage`, under Blood's package [`sql`](sql.md)                     |
| `prepare("SELECT * FROM notes WHERE id = ?").bind(id).first()` | `sql"SELECT * FROM notes WHERE id = $id".query_opt<Entry>()?`                                               |
| `prepare("SELECT * FROM notes ORDER BY id DESC").first()`      | `sql"SELECT * FROM notes ORDER BY id DESC LIMIT 1".query_opt<Entry>()?`, because it fails with several rows |
| `all()`, `run()`                                               | `query_as<Entry>()?`, `exec()?`                                                                             |
| `batch([…])`                                                   | `sql.batch()`                                                                                               |

## Queues

| In JavaScript                                         | In Blood                                                                               |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `send(order)`                                         | `ORDERS.send_json(order)?`                                                             |
| `send(text)`, `send(bytes, { contentType: "bytes" })` | `ORDERS.send(text)?`, `ORDERS.send_bytes(bytes)?`                                      |
| `delaySeconds: 60`                                    | `delay: .Some(std.time.seconds(60))`                                                   |
| `sendBatch([…])`                                      | `ORDERS.send_batch([.json(order), .Text("text")])?`                                    |
| `sendBatch([{ body: order, delaySeconds: 60 }])`      | `ORDERS.send_requests([.{ body: .json(order), delay: .Some(std.time.seconds(60)) }])?` |
| a loop over `batch.messages` with a `try` in it       | `batch.each { message => try ship(message) }`                                          |
| `message.body`                                        | `message.json<Order>()?`, `message.text()`, `message.bytes()`                          |
| `ack()`, `retry({ delaySeconds: 60 })`                | `message.ack()`, `message.retry(delay: .Some(std.time.seconds(60)))`                   |
| `ackAll()`, `retryAll()`                              | `batch.ack_all()`, `batch.retry_all()`                                                 |

## Durable Objects

| In JavaScript                                             | In Blood                                                                    |
| --------------------------------------------------------- | --------------------------------------------------------------------------- |
| `env.ROOMS.getByName("lobby")`, `idFromName` with `get`   | `ROOMS.get_by_name("lobby")`                                                |
| `locationHint: "weur"`                                    | `location_hint: .Some("weur")`                                              |
| `newUniqueId()`, `idFromString(id)` with `get`            | `ROOMS.new_id()?`, `ROOMS.get_by_id(id)`                                    |
| `await room.count()`, `await room.say(text)`              | `room.call<i64>("count")?`, `room.command("say", [.text(text)])?`           |
| `ctx.id.toString()`, `ctx.id.name`                        | `workers.durable_object_id()?`, `workers.durable_object_name()?`            |
| `ctx.blockConcurrencyWhile(…)` in the constructor         | `room.on_start() { … }`                                                     |
| `ctx.storage.get("count")`, `ctx.storage.put("count", 1)` | `workers.Storage.get<i64>("count")?`, `workers.Storage.put("count", 1i64)?` |
| `ctx.storage.list({ prefix: "count" })`                   | `workers.Storage.list<i64>(prefix: "count")?`                               |
| `ctx.storage.transaction(…)`                              | `workers.Storage.transaction() { … }?`                                      |
| `ctx.storage.setAlarm(Date.now() + 60_000)`               | `workers.Storage.set_alarm_in(std.time.seconds(60))?`                       |
| `ctx.storage.getAlarm()`, `ctx.storage.deleteAlarm()`     | `workers.Storage.alarm()?`, `workers.Storage.delete_alarm()?`               |
| `alarm(info)`, `info.retryCount`                          | `room.on_alarm { alarm => … }`, `alarm.retry_count`                         |

## WebSockets

| In JavaScript                                                       | In Blood                                                                                       |
| ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `new WebSocketPair()` and `ctx.acceptWebSocket(server, ["player"])` | `workers.accept_websocket(req, tags: ["player"])?`                                             |
| `webSocketMessage(socket, message)`                                 | `room.on_websocket_message { socket, message => … }`                                           |
| `webSocketClose(socket, code)`, `webSocketError(socket, error)`     | `room.on_websocket_close { … }`, `room.on_websocket_error { … }`                               |
| `ctx.getWebSockets("player")`                                       | `workers.websockets(tag: .Some("player"))?`                                                    |
| `serializeAttachment(player)`, `deserializeAttachment()`            | `socket.attach(Player { name: "Ada" })?`, `socket.attachment<Player>()?`                       |
| `ctx.setWebSocketAutoResponse(…)`                                   | `workers.set_websocket_auto_response("ping", "pong")?`                                         |
| `new WebSocketPair()` outside of a Durable Object                   | `workers.websocket(req) { socket => … }?`                                                      |
| `socket.addEventListener("message", …)`                             | `while socket.receive()? is .Some(message) { … }`                                              |
| `new WebSocket("wss://example.com")`                                | `workers.connect_websocket(.get("wss://example.com"))?`                                        |
| `send(text)`, `send(JSON.stringify(player))`, `close(1000, "done")` | `socket.send(text)?`, `socket.send_json(player)?`, `socket.close(code: 1000, reason: "done")?` |

## Workflows

| In JavaScript                                                                | In Blood                                                                                       |
| ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `env.SIGNUPS.create({ id, params })`                                         | `SIGNUPS.create(order, id: .Some(id))?`                                                        |
| `event.payload`, `event.instanceId`                                          | `run.params<Order>()?`, `run.id`                                                               |
| `event.schedule?.cron`, `event.schedule?.scheduledTime`                      | `if run.schedule is .Some(schedule) { … }`, with `schedule.cron` and `schedule.scheduled_time` |
| `await step.do("charge", { timeout: "1 minute" }, …)`                        | `run.do("charge", timeout: std.time.seconds(60)) { try charge(order) }?`                       |
| `await step.do("charge", { retries: { limit: 3, delay: "10 seconds" } }, …)` | `run.do("charge", retries: 3, retry_delay: std.time.seconds(10)) { try charge(order) }?`       |
| `await step.do("thank", …)`, which returns nothing                           | `run.command("thank") { try thank(receipt) }?`                                                 |
| `ctx.attempt`, in the callback of `step.do`                                  | `run.attempt()`                                                                                |
| `await step.sleep("a minute", "1 minute")`                                   | `run.sleep("a minute", std.time.seconds(60))?`                                                 |
| `(await step.waitForEvent("the money", { type: "paid" })).payload`           | `run.wait_for_event<bool>("the money", type: "paid")?`                                         |
| `throw new NonRetryableError(…)`                                             | `fail workers.Error.non_retryable("there is no receipt")`                                      |
| `return receipt`                                                             | `run.set_output(receipt)?`                                                                     |
| `sendEvent({ type: "paid", payload: true })`                                 | `instance.send_event("paid", true)?`                                                           |
| `(await instance.status()).output`                                           | `instance.status()?.output_json<str>()?`                                                       |

## Mail and connections

| In JavaScript                                                 | In Blood                                                                                               |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `env.MAIL.send({ from, to, subject, text })`                  | `MAIL.send(from: .new("shop@example.com"), to: [.new(address)], subject: "Hi", text: .Some("Hello"))?` |
| `message.setReject(reason)`, `await message.forward(address)` | `message.reject("too large")`, `message.forward("ada@example.com")?`                                   |
| `connect({ hostname, port }, { secureTransport: "on" })`      | `workers.connect(host, port)?`. It encrypts unless you say `tls: .Off`                                 |
| `secureTransport: "starttls"`, `socket.startTls()`            | `workers.connect(host, port, tls: .StartTls)?`, `workers.start_tls(fd)?`                               |
| `env.DB.connectionString`                                     | `DB.connection_string()?`                                                                              |

## JavaScript's own functions

| In JavaScript                                           | In Blood                                                                  |
| ------------------------------------------------------- | ------------------------------------------------------------------------- |
| `console.log("an order", { id })`, `console.error`      | `std.Log.info("an order", [.Str("id", id)])`, `std.Log.error("no order")` |
| `tracing.enterSpan("refresh", async (span) => { … })`   | `std.Log.with_span("refresh", [.Str("day", day)]) { … }?`                 |
| `JSON.stringify(order)`, `JSON.parse(text)`             | `std.json.encode(order)`, `std.json.decode<Order>(text)?`                 |
| `Date.now()`, `new Date().toISOString()`                | `std.sys.Clock.wall()`, `std.time.format_rfc3339(…)`                      |
| `await scheduler.wait(1000)`, `setTimeout`              | `std.time.sleep(std.time.seconds(1))`                                     |
| `crypto.randomUUID()`, `crypto.getRandomValues(…)`      | `std.Uuid.v4()?`, `std.sys.Random.bytes(32)?`                             |
| `crypto.subtle.digest("SHA-256", …)`, `sign("HMAC", …)` | `std.crypto.sha256(text)`, `std.crypto.hmac_sha256(secret, text)`         |
| `crypto.subtle.timingSafeEqual(a, b)`                   | `std.crypto.ct_eq(a, b)`                                                  |
| `btoa(…)`, `Buffer.from(…).toString("base64")`          | `std.enc.base64_str(a, .Standard)`                                        |

## Types

| In TypeScript                                    | In Blood                                                               |
| ------------------------------------------------ | ---------------------------------------------------------------------- |
| `KVNamespace`                                    | `workers.Kv.Namespace`                                                 |
| `R2Bucket`, `R2Object`, `R2MultipartUpload`      | `workers.R2.Bucket`, `workers.R2.Object`, `workers.R2.MultipartUpload` |
| `Queue`, `MessageBatch`, `Message`               | `workers.Queue`, `workers.Queue.Batch`, `workers.Queue.Message`        |
| `DurableObjectNamespace`, `DurableObjectStub`    | `workers.DurableObject.Namespace`, `workers.Fetcher`                   |
| `Fetcher`, `Service`                             | `workers.Fetcher`                                                      |
| `Workflow`, `WorkflowInstance`                   | `workers.Workflow`, `workers.Workflow.Instance`                        |
| `WorkflowEvent` and `WorkflowStep`               | `workers.Workflow.Run`                                                 |
| `SendEmail`, `ForwardableEmailMessage`           | `workers.Email.Binding`, `workers.Email.Incoming`                      |
| `ScheduledController`, `TraceItem`, `Hyperdrive` | `workers.Scheduled`, `workers.Trace`, `workers.Hyperdrive`             |

What isn't in these tables can still be there: `workers.Js` [calls anything in JavaScript](javascript.md) by its name. [Limits](limits.md) has what Blood can't do.
