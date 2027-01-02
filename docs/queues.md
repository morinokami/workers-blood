# Queues

[Cloudflare Queues](https://developers.cloudflare.com/queues/) keep messages until a Worker has handled them. That gets slow work out of a request, and work that may
fail is tried again. A Worker can send messages to itself or to another one.

`cloudflare.config.ts` says which queue a binding stands for, and whose messages the Worker handles. `PARCELS` is a namespace of [Workers KV](kv.md), for what has been packed:

```ts
env: { PARCELS: bindings.kv(), ORDERS: bindings.queue({ name: "orders" }) },
triggers: [triggers.queue({ name: "orders" })],
```

`cf dev` has a queue of its own. On Cloudflare, the deployment creates the queue that a binding names. For a Worker without such a binding, which only handles the messages, run
`npx cf queues create --queue-name orders` before you deploy it.

```blood
priv const ORDERS: workers.Queue = workers.queue("ORDERS")
priv const PARCELS: workers.Kv.Namespace = workers.kv("PARCELS")

@derive(std.Json, Eq, Show)
priv struct Order { id: str, item: str, count: u64 }
```

A request sends an order with `ORDERS.send_json(order)?` and is done. The queue hands it to `pack`, a moment later:

```blood
priv fn pack(message: workers.Queue.Message) needs { workers.Kv } fails { workers.Error } {
    let order: Order = message.json()?
    if order.count > 100 { fail workers.Error { message: "there aren't ${order.count} of ${order.item}" } }
    PARCELS.put(order.id, "${order.count} x ${order.item}\n")?
}

pub fn main() {
    provide { workers.Live } {
        workers.on_fetch { req => try handle(req) }
        workers.on_queue { batch => batch.each { message => try pack(message) } }
    }
}
```

The whole program is in [`examples/queues`](../examples/queues/src/main.blood).

## Sending

`send` takes text, `send_json` any value with JSON, and `send_bytes` bytes. A message has at most 128 KB. Text travels as JSON, in which a quote or a line break takes two bytes.
`send_batch` sends up to 100 messages at once, with at most 256 KB together:

```blood
priv fn place(orders: [Order]) needs { workers.Queues } fails { workers.Error } {
    ORDERS.send_batch([.json(order) for order in orders])?
}
```

Each of the four takes a `delay`. The queue holds the message back for that long, which can be up to 24 hours:

```blood
priv fn remind(user: str) needs { workers.Queues } fails { workers.Error } {
    REMINDERS.send(user, delay: .Some(std.time.seconds(60 * 60)))?
}
```

With `send_batch`, all messages wait for the same time. `send_requests` is for messages that don't:

```blood
/// Reminds a user after an hour, and again after a day.
priv fn remind_twice(user: str) needs { workers.Queues } fails { workers.Error } {
    REMINDERS.send_requests([
        .{ body: .Text(user.clone()), delay: .Some(std.time.seconds(60 * 60)) }
        .{ body: .Text(user.clone()), delay: .Some(std.time.seconds(24 * 60 * 60)) }
    ])?
}
```

It takes a `delay` behind the list too, for the messages that have none of their own. The limits are those of `send_batch`.

## Handling

A queue delivers messages in batches. `batch.each` runs a handler for one message after another, and decides about each by itself: when the handler returns, the
message is done, and when it fails, the failure goes to the log and the message is delivered again. Without `batch.each`, one bad message has the whole batch
delivered again.

`message.text()`, `message.json()` and `message.bytes()` read a message, however it was sent. `message.timestamp` says when that was, and `message.attempts` how often
it was delivered.

A handler can also decide by itself, with `message.ack()` and `message.retry()`. The first decision counts, so `batch.each` doesn't change it any more:

```blood
/// Passes an order on to the warehouse. While that is busy, it waits a minute longer after every attempt.
priv fn pass_on(message: workers.Queue.Message) needs { workers.Fetch, workers.Queues } fails { workers.Error } {
    let response = workers.fetch(.post("https://warehouse.example.com/", .Text(message.text())))?
    if response.status == 429 {
        message.retry(delay: .Some(std.time.seconds(60 * message.attempts.to_i64())))
    } else if !response.is_ok() {
        fail workers.Error { message: "the warehouse answered ${response.status}" }
    }
}
```

Some work is better done for a whole batch. Then all of its messages are done when the handler returns, and all are delivered again when it fails:

```blood
/// Counts a whole batch with one call.
priv fn count(batch: workers.Queue.Batch) needs { workers.Fetch } fails { workers.Error } {
    COUNTERS.get_by_name("visits").command("add", [.int(batch.messages.len().to_i64())])?
}
```

`COUNTERS` are Durable Objects with the `add` from [Storage](storage.md). Leave out its `set_alarm_in` here, or the number starts again from zero after five seconds without a
visit.

When many messages wait, Cloudflare handles several batches at once, unless the trigger has `maxConcurrency: 1`. An object counts them one after another. A number that the
handler reads from Workers KV and writes back would miss some. A message that arrives twice counts twice, which does little harm here.

`batch.ack_all()` and `batch.retry_all()` decide about all messages that have no decision yet, whatever the handler does afterwards.

A Worker that handles several queues tells them apart by their name:

```blood
workers.on_queue { batch => try {
    match batch.queue {
        "visits" => count(batch)?
        _ => batch.each { message => try pass_on(message) }
    }
} }
```

## Testing

In a [test](testing.md), a queue delivers nothing by itself. `workers.Queues.Memory` has the messages that were sent, and knows what became of the ones that a handler got:

```blood
test "packs what was ordered, unless it is too much" {
    provide { workers.Memory } {
        for order in [Order { id: "a", item: "tea", count: 2 }, Order { id: "b", item: "tea", count: 200 }] {
            assert handle(workers.Request.post("/").with_json(order))?.status == 202
        }
        let messages = workers.Queues.Memory.sent(ORDERS)
        workers.Queue.Batch { queue: "orders", messages }.each { message => try pack(message) }
        assert handle(.get("/a"))?.body == .Text("2 x tea\n")
        assert (try handle(.get("/b"))) == .Err(workers.Error { status: 404, message: "there is no parcel b yet" })
        assert workers.Queues.Memory.acked() == ["1"]
        assert workers.Queues.Memory.retried() == [("2", .None)]
    }
}
```

`workers.Queues.Memory.delays(ORDERS)` says how long each message has to wait. For another number of attempts, or a message that somebody else sent, make one:
`workers.Queue.Message { id: "1", attempts: 3, body: .Text("tea") }`. What Cloudflare refuses to send fails in a test too: a message that is too large, too many at once, or a
delay of more than 24 hours.

## Good to know

- **A message can arrive twice**, even one that was done, and the order isn't guaranteed. So handle a message in a way that does no harm the second time. `message.id` stays the
  same when a message is delivered again.
- A message that fails too often is deleted. That is after 3 retries, unless the trigger in the configuration has other `maxRetries`. With a `deadLetterQueue` the
  message goes there instead.
- `maxBatchSize` and `maxBatchTimeout` of the trigger say how many messages the queue collects for a batch, and for how long. A handler has 15 minutes for a batch, and can
  compute for 30 seconds of them unless `limits.cpuMs` in the configuration allows more. On Cloudflare's free plan, it can compute for 10 milliseconds.
- When a message makes the program trap in `batch.each`, that costs only this message, like a failure. `main` runs again for the rest of the batch. A trap anywhere else
  has all messages delivered again that have no decision yet.
- Workers in JavaScript can send messages to yours, and the other way round. What isn't text or bytes arrives as JSON: a `Date` as text, and a `Map` as `{}`.
  Bytes reach a Worker in JavaScript as a `Uint8Array`, but in `cf dev` as an `ArrayBuffer`. `new Uint8Array(body)` takes both.
- On Cloudflare, what a Worker in JavaScript sends with `contentType: "text"` can arrive garbled, as `hÃ©llo` instead of `héllo`. Leave the option out there, and the text
  travels as JSON, as from this library. A
  [pull consumer](https://developers.cloudflare.com/queues/configuration/pull-consumers/#content-types) gets such a text in quotes, and in Base64.
- Integers past 2^53 stay exact between Workers in Blood. In JavaScript they arrive as a `BigInt`. A message that has one can't be read in the dashboard or by a pull consumer,
  because it is sent in JavaScript's own format instead of JSON.
- **With a layer of your own in `main`** around `workers.Queues`, `send_requests` calls `send` once for each delay, so that nothing can get past the layer. That is also true
  when the layer has no `send`. When the queue refuses one of these calls, the messages of those before it have been sent.
- `cf dev` tries a message 3 times in all, and collects at most 5, unless the configuration says otherwise. When a queue refuses a message there, because it is too large
  for example, the error is only `Unknown Internal Error`. When a handler fails or traps outside `batch.each`, `cf dev` delivers the whole batch again, also the messages
  with an `ack`. Cloudflare doesn't do that.
