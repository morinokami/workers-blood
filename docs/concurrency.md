# Several things at once

`NOTES.get_json` returns when the value is there, and so does every function that asks another place. So two of them, one after the other, take the sum of their times. When neither
needs what the other returns, both can go on at the same time. For this, there are functions that begin with `start_`:

```blood
@derive(std.Json, Eq, Show)
priv struct Note { title: str }

@derive(Eq, Show)
priv struct Page { note: Note, views: i64 }

priv const NOTES: workers.Kv.Namespace = workers.kv("NOTES")
priv const VIEWS: workers.DurableObject.Namespace = workers.durable_objects("Views")

/// A note, and how often it was read.
priv fn page(id: str) -> Option<Page> needs { workers.Kv, workers.Fetch, workers.Js } fails { workers.Error } {
    let views = VIEWS.get_by_name(id).start_call<i64>("count")
    let note = NOTES.get_json<Note>(id)? ?? return .None
    .Some(Page { note, views: views.wait()? })
}
```

`start_call` doesn't wait for the Durable Object that counts. It returns a `workers.Promise`, and KV can look for the note in the meantime. `wait` returns the result as soon as it is
there, and fails if the call did.

| Function                                                     | What it starts                                                                             | What `wait` returns                                 |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------ | --------------------------------------------------- |
| `start_get(key)`, `start_get_json<T>(key)`                   | Reading a value of [KV](kv.md), with the options of `get`                                  | The same as `get` and `get_json<T>`                 |
| `start_call<T>(method, args)`, `start_command(method, args)` | A call of [another Worker or a Durable Object](classes.md#methods-that-other-workers-call) | The same as `call<T>`. For `start_command`, nothing |

What has no such function, such as a query to [D1](sql.md), goes in between: start the others, make the query, and then wait for the others. And `start` of `workers.Js`
[starts anything else](javascript.md#several-calls-at-once) that JavaScript can do.

A list can start something for each of its entries. Start all of them before you wait for the first. With both in one expression, each would wait for the one before:

```blood
/// How often these notes were read, all of them together.
priv fn total_views(ids: [str]) -> i64 needs { workers.Fetch, workers.Js } fails { workers.Error } {
    let counts = [VIEWS.get_by_name(id).start_call<i64>("count") for id in ids]
    let total: i64 = 0
    for count in counts { total += count.wait()? }
    total
}
```

Some functions take a list, do all of it at once, and wait for everything:

- `workers.fetch_all` sends [several requests](requests.md#sending-requests) to other servers.
- `get_many` reads [many keys](kv.md#many-keys-at-once) from KV, and Cloudflare counts 100 of them as one call.

## Good to know

- **A promise has its result once.** Keep what `wait` returns, because a second `wait` fails, also in the next round of a loop.
- **Nobody has to wait** for a result that isn't needed any more. Above, that is the number of views when there is no note. But wait for whatever has to get done: when the handler
  ends, Cloudflare can drop what is still on its way, and nobody hears if it fails. A test doesn't notice when such a `wait` is missing, because everything is done right away
  there. If the client shouldn't wait for that, [answer first](requests.md#going-on-after-the-answer).
- **Before a [transaction](storage.md#all-or-nothing) of a Durable Object**, wait for everything that it needs, or start it inside. Cloudflare holds back the results of what was
  started before, until the transaction is over. So a `wait` for them fails inside, but not in a test.
- **In a handler that runs for long**, such as one for a [WebSocket](websockets.md), wait for everything. A result that nobody takes stays in memory until the event ends.
- **Any of them can arrive first**, also when two calls go to the same Durable Object. Where the order matters, wait for one before you start the next.
- **The limits are the same as without `start_`**, for [calls](classes.md#methods-that-other-workers-call) and for [KV](kv.md#many-keys-at-once). Besides, only [six requests to
  other servers and operations of KV, R2 and the like](https://developers.cloudflare.com/workers/platform/limits/#simultaneous-open-connections) can wait for an answer at the same
  time. The next one begins when one of these has been answered. A call through a service binding isn't one of the six, but what the other Worker asks for is.
- **With a layer of your own in `main`**, around KV or `workers.Fetch`, what you start happens one after the other, so that it can't get past the layer. That is also true when the
  layer has no `get` or `call`.
- `wait` needs the service `workers.Js`. The functions in the table don't fail, because `wait` does that in their place.

## In a test

With `workers.Memory`, one thing happens after the other, in the order in which they are started. A [layer](testing.md) that answers `call` answers `start_call` too:

```blood
priv layer TwoViews: workers.Fetch {
    fn call(_to: workers.Fetcher, method: str, _values: [workers.Js.Value]) -> str fails { workers.Error } {
        assert method == "count"
        "2"
    }
}

test "a note comes with its views" {
    provide { workers.Memory } {
        provide { TwoViews } {
            NOTES.put_json("tea", Note { title: "Tea" })?
            assert page("tea")? == .Some(Page { note: Note { title: "Tea" }, views: 2 })
            assert page("milk")? == .None
            assert total_views(["tea", "milk", "bread"])? == 6
        }
    }
}
```

In the same way, one with a `get` for KV answers `start_get`.
