# The cache

[Cloudflare's cache](https://developers.cloudflare.com/workers/runtime-apis/cache/) keeps responses in the data center where a request arrives. It needs no configuration.
`respond` answers from the cache, and makes the response only when there is none:

```blood
priv fn titles(req: workers.Request) -> workers.Response needs { workers.Caches, workers.Kv, workers.Streams } fails { workers.Error } {
    workers.cache().respond(req) {
        let titles = [key.name.clone() for key in NOTES.list()?.keys]
        workers.Response.json(titles).with_header("cache-control", "max-age=60")
    }?
}
```

`cache-control` says how long the cache keeps it, here for a minute. The client gets the response right away, while it is being stored. Failures aren't stored, and
neither are the answers to anything but a GET.

The key is the URL, including what follows the `?`. For another key, change the URL of the request that `respond` gets:

```blood
priv fn page(req: workers.Request) -> workers.Response needs { workers.Caches, workers.Streams } fails { workers.Error } {
    let key = workers.Request { url: "https://example.com${req.path()}", ..req.clone() }
    workers.cache().respond(key) {
        workers.Response.text("the same for every query\n").with_header("cache-control", "max-age=60")
    }?
}
```

`get`, `put` and `delete` work on the cache directly. That is good for data, too, such as the `Rates` from the page about [requests](requests.md#sending-requests):

```blood
priv const RATES: workers.Cache = workers.cache("rates")

/// The rates, at most ten minutes old.
priv fn recent_rates() -> Rates needs { workers.Caches, workers.Fetch, workers.Streams } fails { workers.Error } {
    let key = workers.Request.get("https://example.com/rates")
    if RATES.get(key)? is .Some(stored) { return stored.body.json()? }
    let response = workers.fetch(.get("https://api.example.com/rates"))?
    let rates: Rates = response.body.json()?
    RATES.put(key, workers.Response.json(rates).with_header("cache-control", "max-age=600"))?
    rates
}
```

A cache with a name is apart from all others. `workers.cache()` is the one that `workers.fetch` uses as well.

## Good to know

- **The URL is the whole key.** Don't store a response that depends on a cookie, the language or who is asking, or one visitor gets the page of another.
- Every data center has a cache of its own. A response that one of them has is missing in the others, `delete` works only where it runs, and the cache may drop a response before
  its time. What should be the same everywhere belongs in [KV](kv.md).
- Without a `cache-control` header, Cloudflare keeps a page for two hours, and `cf dev` doesn't keep it at all. A response with `no-store`, `private` or `set-cookie` isn't
  stored. That is no failure.
- `respond` needs the whole response. After `workers.send` or `workers.stream` there is nothing left to store, and the log says so. The body of a `workers.fetch` is fine: it goes
  to the client and to the cache, without passing through your program.
- A stored response also answers requests for a part of it (`Range`), and those that ask whether it has changed (`If-None-Match` and `If-Modified-Since`). For a part, Cloudflare
  has to know its length. When a body comes from a server that didn't say it, everybody gets the whole.
- Cloudflare promises a working cache only for a Worker on a domain of your own. In the dashboard's editor and in the Playground it does nothing. The alarm of a Durable Object
  has none either, and neither has a Worker that it calls: nothing is stored there, and `delete` fails.
- In a test, `workers.Memory` keeps every response until it is deleted, whatever its headers say.
- `workers.cache` still runs your Worker for every request. [Workers Caching](https://developers.cloudflare.com/workers/cache/) answers without it.
