# TCP, Postgres and Redis

`workers.Live` provides the network of the standard library: `std.sys.Net`, `std.sys.Dns` and `std.sys.Poll`, over the
[TCP sockets](https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/) of Workers. So Blood packages that are the client of some
server work in a Worker as they are.

## Postgres

Blood has a client for Postgres, [`pg`](https://github.com/anomalyco/blood/tree/HEAD/pkg/pg), and
[`sql.pg`](https://github.com/anomalyco/blood/tree/HEAD/pkg/sql/pg) puts it under the [`sql`](https://github.com/anomalyco/blood/tree/HEAD/pkg/sql) package.
With [Hyperdrive](https://developers.cloudflare.com/hyperdrive/) in front of the database, a Worker doesn't pay for a new connection to it with every request:

```ts
env: { DB: bindings.hyperdrive({ id: "00000000000000000000000000000000" }) },
```

On your computer, the zeros are enough. For Cloudflare, `npx cf hyperdrive create --name guestbook` makes a configuration of Hyperdrive, and prints the ID that belongs there. The
address of the database goes into options such as `--origin-host`, which `npx cf hyperdrive create --help` lists.

In the program, `const DB: workers.Hyperdrive = workers.hyperdrive("DB")` names the binding. `DB.connection_string()?` is the URL of the database for the event that is being
handled:

```blood
    let url = DB.connection_string()?
    let config = pg.Config.from_url(url) catch { e => fail workers.Error { message: "$e" } }
    try {
        // One connection for each request. Hyperdrive keeps the ones to the database itself, so this one opens fast.
        // It also encrypts those, so there is no TLS here. The cryptography is for the password.
        provide { crypto.Unaudited, tls.Disabled, sql.pg.Open(sql.pg.PoolConfig { pg: config, max_size: 1 }) } {
            sql.exec_script(TABLE)?
            if visit is .Some(v) { sign(v)? } else { entries()? }
        }
    } catch {
        sql.Error.UniqueViolation => fail workers.Error { status: 409, message: "this name is in the book already" }
        e => fail workers.Error { message: "$e" }
    }
```

Inside, whatever has `needs { sql.Db }` can use the database:

```blood
priv fn entries() -> workers.Response needs { sql.Db } fails { sql.Error } {
    let entries: Vec<Entry> = sql"SELECT id, name, said FROM guestbook ORDER BY id DESC LIMIT 20".query_as()?
    workers.Response.json(entries)
}
```

[`examples/postgres`](../examples/postgres) is the whole program. Its `package.blood` depends on five packages of Blood:

```blood
        Dep { name: "crypto", source: .Blood }
        Dep { name: "pg", source: .Blood, caps: [.Clock, .Fs, .Net, .Random] }
        Dep { name: "sql", source: .Blood, caps: [.Clock] }
        Dep { name: "sql.pg", source: .Blood, caps: [.Clock, .Fs, .Net, .Random] }
        Dep { name: "tls", source: .Blood, caps: [.Fs] }
```

These bring another one with them, which the `workspace.blood` has to approve:

```blood
        Grant { via: ["pg", "tls.io"], source: .Blood, caps: [.Fs, .Net] }
```

Then `blood pkg lock` downloads them, and writes down their versions in `package.lock`, which belongs in your repository. On any other computer, Blood downloads the
same ones by itself. The capabilities are what the packages use on a server. A Worker has no files, and its network is the one of Cloudflare.

`cf dev` connects to the database in the environment variable `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_DB`, where `DB` is the name of the
binding. Set it in the shell, because `cf dev` doesn't take it from a `.env` file.

Three things to know:

- The client adds about 180 KiB to the size of the compressed Worker.
- Blood calls its own TLS an early, unaudited version, and so does this page. Between the Worker and Hyperdrive it isn't needed, and Hyperdrive encrypts
  the rest of the way. So `tls.Disabled` leaves it out. With `tls.Unaudited` in its place, the Worker would grow by another 350 KiB. Don't use that
  to reach a database over the internet.
- `crypto.Unaudited` is Blood's own cryptography, which nobody has audited either. The client logs in with it when it takes a password.

## Other servers

`workers.connect` opens a connection that Cloudflare encrypts, with the certificates that browsers trust. What it returns is a socket like any other
in the standard library, so clients that take one work with it:

```blood
priv fn visits(password: str) -> i64 needs { workers.Live } fails { std.sys.IoError, redis.Error } {
    let socket = workers.connect("redis.example.com", 6380, timeout: .Some(std.time.seconds(5)))?
    // Cloudflare encrypts this connection already.
    provide { tls.Disabled } {
        let client = redis.Client.connect_with_fd(redis.Config { password: password.clone() }, move socket)?
        defer client.close()
        client.incr("visits")?
    }
}
```

[`redis`](https://github.com/anomalyco/blood/tree/HEAD/pkg/redis) and [`tls`](https://github.com/anomalyco/blood/tree/HEAD/pkg/tls) are two of Blood's own packages, so `package.blood`
needs `Dep { name: "redis", source: .Blood }` and `Dep { name: "tls", source: .Blood }`. When you run `blood pkg lock` then, it refuses, and prints the lines
with the capabilities that belong in `package.blood` and `workspace.blood`.

For protocols that begin without encryption, open the connection with `tls: .StartTls`, and call `workers.start_tls(socket)` when it is time. With `.Off`,
`workers.connect` does the same as `std.sys.Net.connect`.

To speak a protocol yourself, use `std.sys.Net`:

```blood
/// What a WHOIS server knows about `domain`.
priv fn whois(server: str, domain: str) -> str needs { workers.Sockets, std.sys.Net } fails { std.sys.IoError } {
    let socket = workers.connect(server, 43, tls: .Off)?
    defer std.sys.Net.close_quiet(move socket)
    std.sys.Net.send(socket, "$domain\r\n")?
    let answer = std.bytes.Bytes.new()
    while std.sys.Net.recv_upto(socket, mut answer, 4096)? > 0 {}
    std.text.from_utf8_lossy(answer)
}
```

## What to expect

- Names of hosts are looked up by Cloudflare. `std.sys.Dns.resolve` returns an address that stands for the name, and is good for connecting
  within the same event only.
- A Worker can connect to servers, but not wait for clients. `listen`, `bind` and UDP fail with `ENOTSUP`.
- [Cloudflare doesn't connect](https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/#considerations) to its own addresses, nor to port 25.
- A connection lasts as long as the event at most, and counts toward the six connections that a request can wait for at once.
