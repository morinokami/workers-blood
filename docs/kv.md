# Workers KV

[Workers KV](https://developers.cloudflare.com/kv/) keeps values by key, and is quick to read from anywhere in the world. A write can take a minute or longer to
show everywhere, and a key accepts one write a second. For something that many people change at once, use a [Durable Object](classes.md#durable-objects).

In `cloudflare.config.ts`, `env` gives a namespace a name, and `workers.kv` finds it by that name:

```ts
env: { NOTES: bindings.kv() },
```

```blood
priv const NOTES: workers.Kv.Namespace = workers.kv("NOTES")

@derive(std.Json, Eq, Show)
priv struct Note { title: str, done: bool = false }

priv fn finish(id: str) -> Note needs { workers.Kv } fails { workers.Error } {
    let note = NOTES.get_json<Note>(id)? ?? fail workers.Error { status: 404, message: "there is no note called $id" }
    let finished = Note { done: true, ..note }
    NOTES.put_json(id, finished)?
    finished
}
```

| Function                                         | What it does                                                                                      |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| `get(key)`, `get_bytes(key)`, `get_json<T>(key)` | Reads a value as text, as bytes, or decoded from JSON. `.None` when there is none                 |
| `put(key, value)`, `put_json(key, value)`        | Stores text or bytes, or something as JSON                                                        |
| `get_body(key)`, `put_body(key, body)`           | The same for bodies. They don't pass through your program, and can have the 25 MiB that KV allows |
| `get_with_metadata(key)`                         | The value with the [metadata](#listing) that was stored next to it                                |
| `get_many(keys)`, `get_many_json<T>(keys)`       | Reads [many keys at once](#many-keys-at-once)                                                     |
| `start_get(key)`, `start_get_json<T>(key)`       | Begins to read a value, so that [something else can go on meanwhile](concurrency.md)              |
| `delete(key)`                                    | Deletes a key                                                                                     |
| `list(…)`                                        | The keys, at most 1000 at a time                                                                  |

`put` takes options for how long the value lasts:

```blood
priv fn log_in(token: str, user: str) needs { workers.Kv } fails { workers.Error } {
    SESSIONS.put(token, user, ttl: .Some(std.time.seconds(12 * 60 * 60)))?
}
```

A `ttl` can't be shorter than 60 seconds. `expires_at` takes a date and time in its place, at least 60 seconds from now.

Large values go to the client straight from KV:

```blood
priv fn photo(req: workers.Request) -> workers.Response needs { workers.Kv } fails { workers.Error } {
    match NOTES.get_body(req.path())? {
        .Some(body) => workers.Response { body }.with_header("content-type", "image/png")
        .None => .empty(404)
    }
}
```

## Many keys at once

A `get` waits for its value before the next one begins. `get_many` takes a list of keys, and asks for all of them at the same time:

```blood
/// The notes with these IDs, without those that are gone.
priv fn favorites(ids: [str]) -> Vec<Note> needs { workers.Kv } fails { workers.Error } {
    [note.clone() for found in NOTES.get_many_json<Note>(ids)? if found is .Some(note)]
}
```

The results are in the order of the keys, and `.None` stands for a key without a value. `get_many` returns text, `get_many_json<T>` decodes it from JSON, and
`get_many_with_metadata` has the metadata too. They either read all of the keys or fail. When a value isn't the expected JSON, the error says which key it belongs to.

- The list can have any length. Cloudflare takes up to 100 keys in one call, and their values can have 25 MB together. For more keys, this library makes several calls at the
  same time. A key that is in the list twice is read once.
- The values have to fit into [memory](limits.md#memory-and-size), where they take several times their size while they arrive.
- Cloudflare [limits how often](https://developers.cloudflare.com/workers/platform/limits/#subrequests) an event can call KV, R2, D1 and its other services together: 1,000
  times in the free plan, and 10,000 times in the paid one unless you set another limit. 100 keys count as one call, but you pay for each key, as with `get`.
- A key that is a whole number below 2^32, such as `42`, takes a call of its own, because Cloudflare's runtime leaves it out of an answer for several keys. A key such as
  `note:42` doesn't.
- The values come as text, with U+FFFD for bytes that aren't UTF-8. To get such bytes as they are, use `get_bytes` or `get_with_metadata`. Keep them out of `get_many`: Cloudflare
  refuses a call for several keys when one of the values isn't UTF-8, and this library then reads each of its keys, up to 100, in a call of its own.

## Listing

`list` returns the keys in order, and a cursor when there are more. A key can have metadata, such as `.text(title)`, or `.json(info)` for anything with `@derive(std.Json)`. It
comes with the list, which saves reading every value:

```blood
/// Stores a note with its title as metadata. The ID begins with `note:`, as in `note:1`, so that `titles` finds it.
priv fn add(id: str, note: Note) needs { workers.Kv } fails { workers.Error } {
    NOTES.put_json(id, note, metadata: .text(note.title))?
}

/// The title of every note, from the metadata alone.
priv fn titles() -> Vec<str> needs { workers.Kv } fails { workers.Error } {
    let titles: Vec<str> = []
    let cursor: Option<str> = .None
    loop {
        let page = NOTES.list(prefix: "note:", cursor: cursor)?
        for key in page.keys { titles.push(key.metadata_json<str>()? ?? "untitled") }
        if page.cursor is .None { return titles }
        cursor = page.cursor.clone()
    }
}
```

Every `put` replaces the metadata too, and one without `metadata` removes it. So this list calls a note `untitled` after `finish` from above. What `get_with_metadata` and `list`
return as metadata is JSON. To store it again as it is, there is `.Json(…)`:

```blood
/// Gives a note another ID. Its metadata goes along, but a `ttl` doesn't: only `list` tells when a key expires.
priv fn move_to(id: str, new_id: str) needs { workers.Kv } fails { workers.Error } {
    let note = NOTES.get_with_metadata(id)? ?? fail workers.Error { status: 404, message: "there is no note called $id" }
    NOTES.put(new_id, note.value, metadata: .Json(note.metadata ?? "null"))?
    NOTES.delete(id)?
}
```

On Cloudflare, `list` can be up to a minute behind, even where `get` finds a new key at once. `cf dev` and `blood test` list it right away. A list that always has
to be right belongs in [D1](sql.md) or a [Durable Object](storage.md).

## Good to know

- The first deployment creates the namespace on Cloudflare. For one that is there already, name its ID: `bindings.kv({ id: "…" })`.
- `npx cf kv keys put tea --body hello --namespace-id NOTES --local` stores something on your computer, also while `cf dev` runs. The name of the binding is the ID there, unless
  the configuration has one.
- In the terminal where `cf dev` runs, pressing `e` opens Cloudflare's [Local Explorer](https://developers.cloudflare.com/workers/local-development/local-explorer/), which is at
  `http://localhost:8787/cdn-cgi/local/explorer`. It shows and changes what KV, R2 and D1 have on your computer.
- `cache_ttl` makes reads of the same key quicker, and lets them be that much out of date: `NOTES.get(id, cache_ttl: .Some(std.time.seconds(300)))`. The least is 30 seconds, and
  without it, Cloudflare takes 60.
- Cloudflare remembers for that long too that a key wasn't there. Whoever asks for it before it is written, for example before the handler of a queue has stored a result, can go
  on getting nothing for a minute. `cf dev` and `blood test` find it at once.
- `put` fails when the metadata is more than 1024 bytes of JSON, or has an integer past 2^53, which JavaScript would round. Write such an integer as text.
- In a test, `workers.Memory` has every namespace, and each starts empty. Nothing expires there, because its clock stands still. To see what happens when a key is gone, bring a
  clock that you can move, as in [the test of `is_stale`](r2.md#testing).
