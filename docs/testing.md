# Testing

## On your computer, without Cloudflare

`blood test` runs the tests in your package as a native program, in milliseconds. A function that `needs { workers.Kv }` doesn't care where its KV
comes from. In the Worker, `main` provides `workers.Live`. In a test, `workers.Memory` has the same services in memory:

```blood
test "a link can be stored, followed and deleted" {
    provide { workers.Memory } {
        let put = handle(.put("/blood", .Text("https://blood-lang.org")))?
        assert put.status == 201
        let get = handle(.get("/blood"))?
        assert (get.status, get.header("location")) == (302, .Some("https://blood-lang.org"))
        assert handle(.get("/"))?.body == .Text(r#"["blood"]"#)
        assert handle(.delete("/blood"))?.status == 204
        assert (try handle(.get("/blood"))) == .Err(workers.Error { status: 404, message: "there is no link called blood" })
    }
}
```

Every `provide { workers.Memory }` starts empty, so tests don't see each other's data. KV, R2, queues, storage and WebSockets have their limits there too: a message that is too
large for a queue fails in a test as it does on Cloudflare.

In `workers.Memory` the clock stands still, random bytes are the same in every run of a test, and there are no environment variables. Nobody answers a
request to another server, or a call to another Worker or to a Durable Object. To change that, provide a layer of your own inside. Here `rates` and
`Rates` are from the page about [requests](requests.md#sending-requests):

```blood
/// Answers in place of the rates server.
priv layer FakeRates: workers.Fetch {
    fn fetch(_to: workers.Fetcher, request: workers.Request, _options: workers.FetchOptions) -> workers.Response fails { workers.Error } {
        assert request.url == "https://api.example.com/rates"
        workers.Response.json(Rates { usd: "1.17", jpy: "183.2" })
    }
}

test "rates come from the server" {
    provide { workers.Memory } {
        provide { FakeRates } {
            assert rates()?.usd == "1.17"
        }
    }
}
```

A layer can also change one thing about a service, for example to see what your code does when KV fails. `..` at its end hands everything else on to the
layer outside, and later versions of this library can add functions to the service without breaking your test:

```blood
priv const NOTES: workers.Kv.Namespace = workers.kv("NOTES")

priv fn keep(id: str, text: str) needs { workers.Kv } fails { workers.Error } { NOTES.put(id, text)? }

/// Refuses to store anything. The rest works as before.
priv layer FullKv: workers.Kv needs { workers.Kv } {
    fn put(_binding: str, _key: str, _value: [u8], _options: workers.Kv.PutOptions) fails { workers.Error } {
        fail workers.Error { message: "KV is full" }
    }
    ..
}

test "a note that KV refuses isn't there" {
    provide { workers.Memory } {
        provide { FullKv } {
            assert (try keep("tea", "one left")) == .Err(workers.Error { message: "KV is full" })
            assert NOTES.get("tea")? == .None
        }
    }
}
```

Such a layer changes nothing but the functions that it has. One with a `get` answers `start_get` [too](concurrency.md#testing), but leaves `get_many` as
it is, for example. One around `workers.Queues` also changes [how `send_requests` sends](queues.md#good-to-know).

The standard library has layers for the rest: `std.sys.Env.Fixed` with variables of your choice, `std.sys.Clock.Test` for a clock that you can move,
`std.sys.Stdio.Capture` to see what was printed. What Cloudflare knows about the client, the ID of a Durable Object, and secrets of the Secrets Store come from
`workers.Platform`, and a layer of yours [can have some of it](requests.md#where-the-client-is).

## In the real runtime

Some things only show in Cloudflare's runtime, [workerd](https://github.com/cloudflare/workerd): the configuration, streaming, Durable Objects that fall asleep, and a
body that is [read twice](requests.md#a-body-that-you-need-twice). Cloudflare's [test server](https://developers.cloudflare.com/workers/testing/test-server/) can run
your Worker in it for a test in JavaScript, with local versions of all bindings. Save this as `worker.test.js`. Node
[knows a test by its name](https://nodejs.org/api/test.html#running-tests-from-the-command-line): it wouldn't run a `worker.js`, and `node --test` would still succeed:

```js
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createTestServer } from "@cloudflare/test-server";

const server = createTestServer({ workers: [{ projectDir: "." }] });
before(() => server.listen());
after(() => server.close());

test("says hello", async () => {
  const response = await server.fetch("/");
  assert.equal(await response.text(), "Hello from Blood!\n");
});
```

`npm install --save-dev @cloudflare/test-server` installs the server. It takes what `cf build` wrote, which is what a deployment would get. So build the Worker before every run,
in the folder of the project:

```bash
npx cf build && node --test
```

The server can run several Workers that call each other, read and write the bindings, trigger a schedule, send an email, and more. Cloudflare calls it experimental, so its
functions can still change. In a project with a `wrangler.jsonc`, use Wrangler's
[`createTestHarness`](https://developers.cloudflare.com/workers/wrangler/api/#createtestharness) instead.

Some things only show on Cloudflare's network, such as how far behind [the list of KV](kv.md#listing) can be. You can try a Worker there
[without an account](deploying.md#without-an-account).
