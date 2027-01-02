# WebSockets

Over a [WebSocket](https://developers.cloudflare.com/workers/runtime-apis/websockets/), both sides send messages whenever they like. A Worker can talk with one
client for as long as that stays. A Durable Object brings many clients together, and sleeps while none of them says anything.

## In a Worker

`workers.websocket` answers the request, and runs your code with this end of the connection:

```blood
priv fn handle(req: workers.Request) -> workers.Response needs { workers.WebSockets } fails { workers.Error } {
    workers.websocket(req) { socket => talk(socket)? }?
}

priv fn talk(socket: workers.WebSocket) needs { workers.WebSockets } fails { workers.Error } {
    while socket.receive()? is .Some(message) {
        match message {
            .Text(text) => socket.send("you said $text")?
            .Bytes(bytes) => socket.send_bytes(bytes)?
        }
    }
}
```

`receive` waits for the next message, and returns `.None` when the client is gone. From then on, your code has up to 30 more seconds. When it is done, the connection
closes with code 1000. When it fails, the client gets code 1011, and the log says why. A request that doesn't ask for a WebSocket fails with status 426.

| Function                                              | What it does                                                                                                                                                           |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `receive()`                                           | Waits for the next message: `.Text(…)`, `.Bytes(…)`, or `.None` when the connection is over. With `timeout`, it fails with a `TimeoutError` when nothing comes by then |
| `message.json<T>()`                                   | Decodes a message that is JSON                                                                                                                                         |
| `send(text)`, `send_bytes(bytes)`, `send_json(value)` | Sends a message. Does nothing when the connection is over                                                                                                              |
| `close(code: 4001, reason: "log in first")`           | Closes the connection after everything that was sent. The code is 1000, or yours to choose from 3000 to 4999                                                           |
| `closed()`                                            | How the connection ended: `code`, `reason` and `was_clean`. `.None` while it is open. Code that only sends has to look at this, because `send` doesn't fail            |

By default, each of these connections takes 320 KiB of the Worker's 128 MB, also while nobody says anything. It can't reach the others. For many clients, or for clients
that talk to each other, use a Durable Object. A handler that sends requests while it talks for hours shouldn't leave any
[response unread](requests.md#sending-requests), because each takes memory until the handler is done. What a client sends takes memory too, until your code
receives it. A handler that waits for somebody else meanwhile can listen to both with `workers.WebSocket.receive_any`.

## In a Durable Object

`workers.accept_websocket` lets the object sleep while its clients stay connected. A message wakes it up, and the class says what happens then:

```blood
workers.define_durable_object("Room") { room =>
    room.on_fetch { req => try join(req) }
    room.on_websocket_message { from, message => try hear(from, message) }
    room.on_websocket_close { _, _ => try tell_who_is_here() }
}
```

`cloudflare.config.ts` names the class too, as for any [Durable Object](classes.md#durable-objects):

```ts
exports: { Room: exports.durableObject({ storage: "sqlite" }) },
```

The Worker passes the client's request on to an object, with `workers.durable_objects("Room").get_by_name(room).fetch(req)?`. `accept_websocket` returns the object's
end of the connection, and the response that takes the other end to the client:

```blood
/// What a room keeps with the socket of everybody in it.
@derive(std.Json)
priv struct Member { name: str }

// ...

priv fn join(req: workers.Request) -> workers.Response needs { workers.WebSockets } fails { workers.Error } {
    let name = req.query("name") ?? fail workers.Error { status: 400, message: "say who you are, as in ?name=Ada" }
    let (socket, response) = workers.accept_websocket(req)?
    socket.attach(Member { name })?
    tell_who_is_here()?
    response
}
```

An object has no memory between two events. What it should know about a client goes into `attach`, and `workers.websockets` finds the clients again:

```blood
priv fn tell(news: News) needs { workers.WebSockets } fails { workers.Error } {
    for socket in workers.websockets()? { socket.send_json(news)? }
}
```

| Function                                              | What it does                                                                                                                                                                                                                                           |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `workers.websockets()`                                | The open sockets of the object, in no order that means anything                                                                                                                                                                                        |
| `workers.accept_websocket(req, tags: ["lobby"])`      | Gives a socket up to ten tags. `workers.websockets(tag: .Some("lobby"))` finds the ones with a tag, and `socket.tags()` has all of a socket's                                                                                                          |
| `socket.attach(value)`, `socket.attachment<T>()`      | Keeps something with a socket for as long as it is connected, up to 16 KB. Text needs a byte for each character, or two when it has one like `ł` or `あ`. [With many numbers, leave room](limits.md#memory-and-size)                                   |
| `workers.set_websocket_auto_response("ping", "pong")` | Has Cloudflare answer a message without waking the object. Call it in `on_start`                                                                                                                                                                       |
| `on_websocket_close { socket, close => … }`           | Runs when a client is gone, whoever ended the connection. The socket still has its attachment and its tags. For a client that never got the connection, because the handler failed after `accept_websocket` or returned something else, it doesn't run |
| `on_websocket_error { socket, error => … }`           | Takes over from `on_websocket_close` when a connection ends with an error, such as a message that is too long                                                                                                                                          |

[`examples/chat`](../examples/chat) is the whole program, with a page to try it in the browser.

## As a client

`workers.connect_websocket` connects to another server:

```blood
priv fn price(product: str) -> str needs { workers.Fetch, workers.WebSockets } fails { workers.Error } {
    let shop = workers.connect_websocket(.get("wss://shop.example.com/prices"), timeout: .Some(std.time.seconds(5)))?
    shop.send("how much is $product?")?
    match shop.receive(timeout: .Some(std.time.seconds(5)))? {
        .Some(.Text(price)) => price.clone()
        _ => fail workers.Error { message: "the shop didn't answer" }
    }
}
```

A service binding and a Durable Object have `connect_websocket` too. The connection ends with the handler, if not earlier.

`workers.WebSocket.receive_any` waits for several sockets at once:

```blood
/// Lets a client and a server talk through this Worker, which sees all that they say.
priv fn relay(client: workers.WebSocket) needs { workers.Fetch, workers.WebSockets } fails { workers.Error } {
    let server = workers.connect_websocket(.get("wss://example.com/live"))?
    loop {
        let (from, message) = workers.WebSocket.receive_any([client, server])?
        let to = if from == client { server } else { client }
        match message {
            .Some(.Text(text)) => to.send(text)?
            .Some(.Bytes(bytes)) => to.send_bytes(bytes)?
            .None => return
        }
    }
}
```

A Worker that doesn't care what they say returns the response of `fetch(req)` instead, and is out of the way from then on.

## Testing

In `workers.Memory`, a test has both ends of a connection. `workers.websocket` would run `talk` before the test gets the client's end. So the test calls `accept_websocket`,
which returns the Worker's end, and the client's with the response:

```blood
test "answers what a client says" {
    provide { workers.Memory } {
        let request = workers.Request.get("/").with_header("upgrade", "websocket")
        let (socket, response) = workers.accept_websocket(request)?
        let client = response.websocket()?
        client.send("hi")?
        talk(socket)?
        assert client.receive()? == .Some(.Text("you said hi"))
    }
}
```

Outside of tests, `accept_websocket` works only in a Durable Object, and its sockets can't `receive`. In a test, `receive` doesn't wait: as soon as no message is left, it
returns `.None`, or fails if it has a `timeout`.

## Good to know

- **Connections end**, for example when you deploy or when Cloudflare updates its servers. A client has to be ready to connect again.
- Any website can open a WebSocket to your Worker in the browsers of its visitors. If you know your users by a cookie, compare `req.header("origin")` with your
  own address first.
- A browser that offers protocols hangs up unless you choose one: with `workers.websocket(req, protocol: .Some("two"))`, or in a Durable Object with
  `response.with_header("sec-websocket-protocol", "two")`.
- The messages of one client are handled one after another. In a Durable Object, those of others can come in between while a handler waits for something other
  than storage.
- When `on_websocket_message` or `on_websocket_close` fails, the log says why, and the connection stays as it is.
- A message can have up to 32 MiB. A longer one ends the connection, and the client gets the code 1009. Anything that isn't a proper WebSocket message ends it too, and the client
  gets 1002. In the Worker, `closed()` has 1006 for both, and the reason.
- To Cloudflare, a connection to a Worker is one request, and all of its messages share that request's
  [limit of CPU time](https://developers.cloudflare.com/workers/platform/limits/#cpu-time). In a Durable Object, every message has the whole limit to itself.
- A client that a Durable Object sends away while it handles something else hears the reason at once, but its `close` event can come some seconds later.
- Only the clients of `accept_websocket` let an object sleep. While it is connected to another server, it stays awake.
