# Routing and cookies

## Routes

`workers.router` finds the code that answers a request, by its method and its path:

```blood
priv fn handle(req: workers.Request) -> workers.Response needs { workers.Kv } fails { workers.Error } {
    let r = workers.router(req)
    r.get("/") { _ => .text("Hello!") }
    r.get("/notes/:id") { path => show(path.get("id"))? }?
    r.delete("/notes/:id") { path =>
        NOTES.delete(path.get("id"))?
        workers.Response.empty(204)
    }?
    r.get("/files/*name") { path => send_file(path.get("name"))? }?
    r.any("/admin/*") { _ => admin(req)? }?
    r.finish()
}
```

The first route that matches answers, and the ones after it do nothing. When none matches, `finish` answers with status 404, or with 405 and an `Allow` header if the
path has routes for other methods. For an answer of your own, make `r.any("/*") { _ => … }` the last route.

`get` answers HEAD requests too, without the body. `post`, `put`, `patch` and `delete` are for their methods, `on` is for one that you name, as in
`r.on(.Options, "/notes") { … }`, and `any` is for all of them.

A route fails with what its function fails with. So a function that can fail takes two `?`: one inside, for what it calls, and one after the route. A function that can't
fail takes none.

| Pattern        | Matches                                                           | `path.get(…)` |
| -------------- | ----------------------------------------------------------------- | ------------- |
| `/notes`       | `/notes` and nothing else. `/notes/` and `/Notes` are other paths |               |
| `/notes/:id`   | `/notes/1`, `/notes/a%2Fb`                                        | `1`, `a/b`    |
| `/files/*name` | `/files/a/b.png`, but not `/files/`                               | `a/b.png`     |
| `/admin/*`     | `/admin/users`, `/admin/` and `/admin`                            |               |

A name is `:id`, and not `{id}` as in Blood's package [`http`](apis.md): a `{` in a pattern stops the program, so that you notice.

Patterns are plain text: write `/café`, not `/caf%C3%A9`. The path is split at its slashes first, and then each segment is decoded by itself. What a name stands for is never
empty, but the client chose it, and anything else can be in it: `..%2Fsecret` arrives as `../secret`.

Routes that share something, such as a check, go into a function with a router of its own. Its patterns are whole paths too:

```blood
priv fn admin(req: workers.Request) -> workers.Response needs { workers.Kv } fails { workers.Error } {
    let user = user(req)?
    let r = workers.router(req)
    r.get("/admin") { _ => .text("Hello, $user!") }
    r.get("/admin/users/:name") { path => .text("This is ${path.get("name")}") }
    r.finish()
}
```

`user` is in the next section. Such a check doesn't belong between two routes, because there it would also run for requests that already have their answer.

## Cookies

`with_cookie` gives the browser a cookie, and `req.cookie(name)` reads it when it comes back. This is a login:

```blood
/// Starts a session, with a token that nobody can guess.
priv fn log_in(user: str) -> workers.Response needs { workers.Kv, std.sys.Random } fails { workers.Error } {
    let bytes = std.sys.Random.bytes(32) catch { e => fail workers.Error { message: "no random bytes: $e" } }
    let token = std.enc.hex_str(bytes)
    let day = std.time.seconds(24 * 60 * 60)
    SESSIONS.put(token, user, ttl: .Some(day))?
    workers.Response.redirect("/").with_cookie("session", token, max_age: .Some(day))
}

/// Who it is that has logged in.
priv fn user(req: workers.Request) -> str needs { workers.Kv } fails { workers.Error } {
    let token = req.cookie("session") ?? fail workers.Error { status: 401, message: "log in first" }
    SESSIONS.get(token)? ?? fail workers.Error { status: 401, message: "log in again" }
}

priv fn log_out(req: workers.Request) -> workers.Response needs { workers.Kv } fails { workers.Error } {
    if req.cookie("session") is .Some(token) { SESSIONS.delete(token)? }
    workers.Response.redirect("/").with_cookie("session", "", max_age: .Some(std.time.seconds(0)))
}
```

A value can be any text. It is encoded on its way out, and decoded on its way in. `req.cookies()` has all cookies of the request.

The defaults suit a session:

| Option      | Default | Meaning                                                                                                                                                                                  |
| ----------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `max_age`   | `.None` | How long the browser keeps the cookie. Without it, until the browser is closed. A time of zero deletes the cookie                                                                        |
| `path`      | `"/"`   | The cookie comes back with requests for this path and the ones below it                                                                                                                  |
| `domain`    | `.None` | `.Some("example.com")` shares the cookie with all subdomains. Without it, only the host that set the cookie gets it back                                                                 |
| `secure`    | `true`  | The cookie only travels over HTTPS. Chrome makes an exception for `http://localhost`, where `cf dev` runs                                                                                |
| `http_only` | `true`  | Scripts in a page can't see the cookie                                                                                                                                                   |
| `same_site` | `.Lax`  | Whether the cookie comes along when another site starts the request: `.Strict` is never, `.Lax` only for a page that the browser opens with GET, such as from a link, and `.None` always |

- A client can send any cookie it likes. So a cookie proves nothing, unless its value is as hard to guess as the token above.
- A cookie is only deleted by the `path` and the `domain` that it was set with.
- Browsers ignore a cookie when its name and its encoded value have more than 4096 bytes together.
- These are mistakes in the program, and stop it: a name that no cookie can have, a `path` that doesn't begin with `/`, a `path` or a `domain` with a `;`, a control
  character or anything outside of ASCII in it, and `same_site: .None` with `secure: false`, which browsers ignore. A value can't add anything to the cookie, whatever is
  in it.
