# Storage of Durable Objects

Every [Durable Object](classes.md#durable-objects) has [storage](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/) of its own: values by
key, an alarm, and a database, which is on [another page](sql.md#durable-objects). `workers.Storage` is the storage of the object that is handling the event. So there is
no binding to name, and nobody else can reach it. A Worker that wants something from it calls a method of the object.

`cloudflare.config.ts` names the class, as for any Durable Object:

```ts
exports: { Counter: exports.durableObject({ storage: "sqlite" }) },
```

This counter starts again from zero when nobody has counted for five seconds:

```blood
priv fn count() -> i64 needs { workers.Storage } fails { workers.Error } { workers.Storage.get<i64>("count")? ?? 0 }

/// However many requests come at once, nobody else counts between these lines.
priv fn add(n: i64) -> i64 needs { workers.Storage, std.sys.Clock } fails { workers.Error } {
    let total = count()? + n
    workers.Storage.put("count", total)?
    // This moves the alarm if it is already set.
    workers.Storage.set_alarm_in(std.time.seconds(5))?
    total
}
```

```blood
workers.define_durable_object("Counter") { counter =>
    counter.on_call("count") { _ => try count() }
    counter.on_call("add") { call => try { add(call.arg(0)?)? } }
    counter.on_alarm { _ => try workers.Storage.delete_all() }
}
```

[`examples/durable-objects`](../examples/durable-objects) is the whole program.

The object takes no other event between two calls to its storage. That is why `add` counts correctly. When the handler waits for something else in between, such as a
`fetch`, others get their turn.

| Function                                                            | What it does                                                                               |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `get<T>(key)`, `put(key, value)`                                    | Reads or stores anything that has a JSON form. Reading gives `.None` when there is nothing |
| `get_bytes(key)`, `put_bytes(key, value)`                           | The same for bytes                                                                         |
| `delete(key)`                                                       | Deletes a key, and says whether it was there                                               |
| `list<T>(…)`                                                        | Keys with their values, in order                                                           |
| `transaction() { … }`                                               | Writes all that the block writes, or nothing                                               |
| `set_alarm(at)`, `set_alarm_in(delay)`, `alarm()`, `delete_alarm()` | Sets, reads and deletes the time at which `on_alarm` runs                                  |
| `delete_all()`                                                      | Deletes everything                                                                         |

## Lists

Keys are in the order of their bytes. There, `10` comes before `9`, so numbers in a key need zeros in front:

```blood
/// Keeps a message under a number of its own.
priv fn say(message: Message) needs { workers.Storage } fails { workers.Error } {
    let number = (workers.Storage.get<u64>("last")? ?? 0) + 1
    let key = "message/"
    key.push_u64_pad_start(number, 9, std.text.Char('0'))
    workers.Storage.put(key, message)?
    workers.Storage.put("last", number)?
}

/// The twenty messages that follow the one at `key`, or the first twenty.
priv fn messages_after(key: Option<str>) -> Vec<(str, Message)> needs { workers.Storage } fails { workers.Error } {
    workers.Storage.list(prefix: "message/", start_after: key.clone(), limit: .Some(20))?
}
```

A list has to fit in memory. Give it a `limit` where it can get long, and use its last key as the `start_after` of the next one. `start`, `end` and `reverse` pick
other parts.

## All or nothing

A handler that fails keeps what it has written until then. A transaction keeps everything or nothing:

```blood
/// Puts `n` things on a shelf, and returns how many are there now.
priv fn stock(shelf: str, n: i64) -> i64 needs { workers.Storage } fails { workers.Error } {
    let total = (workers.Storage.get<i64>(shelf)? ?? 0) + n
    workers.Storage.put(shelf, total)?
    total
}

/// Carries `n` things from one shelf to the other, if there are as many.
priv fn carry(n: i64, from: str, to: str) needs { workers.Storage } fails { workers.Error } {
    workers.Storage.transaction() {
        stock(to, n)?
        if stock(from, -n)? < 0 { fail workers.Error { message: "there isn't enough on the $from shelf" } }
    }?
}
```

- Only a failure undoes anything. `return` leaves the block, not the function, and what the block wrote stays.
- An alarm that is set inside is undone too. `delete_all` fails inside.
- When a transaction inside another one fails, it is undone alone.
- The object takes no other event until the transaction is over, whatever it waits for. When that takes 30 seconds, everything is undone, and the handler fails. So fetch
  what you need before it begins, and [wait](concurrency.md) for what you have started: its result can't arrive during the transaction.

## Alarms

An object has one alarm, and setting it again moves it. When the time comes, `on_alarm` runs, even if the object has to be started for that. It can be up to a minute
late. When it fails, Cloudflare runs it again, up to six more times: first after two seconds, and then each time after a longer pause.

## In a test

`workers.Memory` has the storage of one object, which starts empty. It answers like the real one, transactions and the limit of 8 MB included. But the alarm doesn't go off, so
call what handles it.

```blood
test "counts, and sets the alarm" {
    provide { workers.Memory } {
        assert count()? == 0
        assert workers.Storage.alarm()? == .None
        assert add(1)? == 1
        assert add(2)? == 3
        assert count()? == 3
        assert workers.Storage.alarm()? is .Some(_)
    }
}
```

For a second object, provide another `workers.Storage.Memory` inside.

## Good to know

- A bare number needs a type when nothing else gives it one: `put<i64>("count", 0)`, `get<i64>("count")? ?? 0`.
- A key and its value can have 8 MB together. [With many numbers, leave room](limits.md#memory-and-size).
- Values are stored as JavaScript's own, so a class can move from JavaScript to Blood, or back, and keep its data. In Blood, a `Date` that JavaScript stored is text,
  and a `Map` is `{}`.
- When the client goes away, `on_fetch` of an object goes on to its end, unlike the handler of a Worker, and so does a method from `on_call`.
- `delete_all` leaves the alarm when the compatibility date is before 2026-02-24.
- A class from before Durable Objects had SQLite, with `storage: "legacy-kv"`, works too. Its keys can have 2 KiB and its values 128 KiB, and it has no
  transactions inside others.
