# SQL: D1 and Durable Objects

[D1](https://developers.cloudflare.com/d1/) is a SQLite database for every Worker that has a binding to it, and each [Durable Object](classes.md#durable-objects) has a
SQLite database of its own. For both, you write queries with Blood's package [`sql`](https://github.com/anomalyco/blood/tree/HEAD/pkg/sql):

```blood
@derive(sql.Row, std.Json, Eq, Show)
priv struct Note { id: i64, text: str, written_at: str }

priv fn search(word: str) -> Vec<Note> needs { sql.Db } fails { sql.Error } {
    sql"SELECT * FROM notes WHERE instr(text, $word) ORDER BY id DESC LIMIT 50".query_as<Note>()?
}
```

`$word` is a parameter, and never becomes a part of the SQL. Each field of `Note` takes the column of the same name.

| Function                                                         | What it returns                                                                                                                                                   |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `query_as<T>()`                                                  | All rows                                                                                                                                                          |
| `query_one<T>()`, `query_opt<T>()`                               | The only row. When there is none, the first fails with `NotFound`, and the second returns `.None`. When there are several, both fail with `Decode`: add `LIMIT 1` |
| `scalar<T>()`, `scalar_opt<T>()`                                 | The same for a single value, such as a `count(*)`                                                                                                                 |
| `exec()`                                                         | How many rows changed                                                                                                                                             |
| `returning_all<T>()`, `returning_one<T>()`, `returning_opt<T>()` | The rows of an `INSERT`, `UPDATE` or `DELETE` with `RETURNING`                                                                                                    |

The package has more, such as filters that can be left out, and structs that stand for tables.

## Adding it to a Worker

The layers for Cloudflare are in `workers.sql`, which is in the same npm package as `workers`. Add `"node_modules/workers-blood/pkg/workers/sql"` to the `members` in
`workspace.blood`, and `sql` and `workers.sql` to the `deps` in `src/package.blood`, next to `workers`:

```blood
        Dep { name: "sql", source: .Blood, caps: [.Clock] }
        Dep { name: "workers", caps: [.Clock], allow_ffi: true }
        Dep { name: "workers.sql", caps: [.Clock] }
```

Then run `blood pkg lock`. It downloads `sql` and writes `package.lock`, which belongs in your repository. On any other computer, Blood downloads the same version by itself.

## D1

`cloudflare.config.ts` gives the database a name, and `workers.sql.D1` finds it by that name:

```ts
env: { NOTES: bindings.d1({ id: "00000000000000000000000000000000" }) },
```

```blood
pub fn main() {
    provide { workers.Live, workers.sql.D1("NOTES") } {
        workers.on_fetch { req => try handle(req) }
    }
}
```

The tables come from files such as `migrations/0001_notes.sql`. `cf` runs those that are new, in the database with this ID:

```bash
npx cf d1 migrations apply 00000000000000000000000000000000 --local
```

That is for the database on your computer, where the zeros are enough. **Without `--local`, it is the one on Cloudflare.** Before the first deployment:

1. `npx cf d1 create --name notes` makes the database on Cloudflare, and prints its ID as `uuid`.
2. Write this ID into `cloudflare.config.ts` in place of the zeros.
3. `npx cf d1 migrations apply <ID>` makes the tables there.
4. `npx cf d1 migrations apply <ID> --local` makes them on your computer again, where the new ID stands for another database, which starts empty.

A batch sends several statements at once, and either all of them count or none:

```blood
/// Moves a note to the trash. A batch does everything or nothing, so no note gets lost on the way.
priv fn throw_away(id: i64) needs { sql.Db } fails { sql.Error } {
    let batch = sql.batch()
    let _ = batch.exec(sql"INSERT INTO trash SELECT * FROM notes WHERE id = $id")
    let deleted = batch.exec(sql"DELETE FROM notes WHERE id = $id")
    if batch.run()?.exec(deleted)? == 0 { fail .NotFound }
}
```

D1 has no other transactions, so `sql.tx` fails with `Usage` there. [`examples/d1`](../examples/d1) is the whole program.

## Durable Objects

`workers.sql.Storage` is the database of the object that handles the event. The class needs `storage: "sqlite"` in `cloudflare.config.ts`.

`cf` can't reach into the objects to change their tables. So each object does that itself, when it starts:

```blood
workers.define_durable_object("Bank") { bank =>
    provide { workers.sql.Storage } {
        bank.on_start() { try migrate() }
        bank.on_command("transfer") { call => try transfer_as_asked(call) }
        // ...
    }
}
```

```blood
priv fn migrate() needs { sql.Db } fails { sql.Error } {
    let _ = sql.migrate([
        .{
            version: 1
            name: "accounts"
            up: "CREATE TABLE accounts (name TEXT PRIMARY KEY, money INTEGER CHECK (money >= 0))"
        }
        .{ version: 2, name: "customers", up: "INSERT INTO accounts VALUES ('ada', 10), ('bob', 0)" }
    ])?
}
```

`sql.migrate` remembers what it has done, and does only what is new. Add to the list, but don't change what is in it: that fails with `MigrationMismatch`.

Batches work as they do in D1. An object has transactions as well, in which the program can look at one result before it goes on to the next statement:

```blood
priv fn transfer(from: str, to: str, amount: i64) needs { sql.Db } fails { sql.Error } {
    sql.tx() { mut tx =>
        if tx.exec(sql"UPDATE accounts SET money = money + $amount WHERE name = $to")? == 0 { fail .NotFound }
        if tx.exec(sql"UPDATE accounts SET money = money - $amount WHERE name = $from")? == 0 { fail .NotFound }
    }?
}
```

- When the closure fails, as it does here without one of the accounts or without enough money, nothing of the transaction stays. The same goes for a trap.
- The object takes no other event until the transaction is over. When that takes 30 seconds, everything is undone, and the handler fails. So don't wait for other servers
  inside.
- To call a function that `needs { sql.Db }` inside, put `provide { sql.InTx(tx.id()) } { … }` around the call. A `sql.tx` in that function can then fail and be undone
  alone.

## When a query fails

A `sql.Error` only says what kind of failure it is, such as `UniqueViolation`, `Constraint` or `Syntax`. The reason is in the Worker's logs, with the SQL and without the
values of the parameters. For a constraint, it has the level `debug`, because a program may count on that failure.

When the query works, but its rows don't fit the program, there is nothing in the logs. That is a `Decode`: a column has another type than its field, for example, or
`query_one` got several rows.

What a client gets to know is up to the handler:

```blood
priv fn handle(req: workers.Request) -> workers.Response needs { sql.Db, workers.Streams } fails { workers.Error } {
    let text = req.text()?
    answer(req, text) catch {
        sql.Error.NotFound => fail workers.Error { status: 404, message: "there is no such note" }
        sql.Error.Constraint => fail workers.Error { status: 400, message: "a note needs a text" }
        e => fail workers.Error { message: "the database failed: $e" }
    }
}
```

## Numbers

Rows come through JavaScript, which has only one kind of number.

It can't tell 21.0 from 21. So a field for fractions is a `workers.sql.Real`, which takes both. An `f64` fails with `Decode` when the number happens to be a whole one.

```blood
@derive(sql.Row, Eq, Show)
priv struct Reading { day: str, celsius: workers.sql.Real }
```

It also rounds integers from 2^53 on. They fail with `Decode` rather than arrive as another number. `CAST(id AS TEXT)` in the query gives you such an integer as text. Integers
in parameters arrive as they are, however large.

## Testing

`sql.sqlite` is SQLite written in Blood, and `sql.sqlite.Memory` is a database that starts empty. Tests that use it go into a file such as `src/main_tests.blood`, with the same
`namespace` as `main.blood`. Blood builds the Worker without such files, and without this package:

```blood
test "notes are written, found and thrown away" {
    provide { workers.Memory, sql.sqlite.Memory, std.sys.SystemFs } {
        // The files that make the tables in D1. A path starts in the folder in which `blood test` runs.
        for name in ["0001_notes", "0002_trash"] {
            sql.exec_script(std.sys.Fs.read_text("examples/d1/migrations/$name.sql")?)?
        }
        // ...
```

It is a package that only tests need, so it goes behind the `deps` in `src/package.blood`:

```blood
test_deps: [
    Dep { name: "sql.sqlite", source: .Blood, caps: [.Clock, .Fs, .Random, .Stdio] }
]
```

It brings another one with it, which `workspace.blood` has to approve. That goes between `grants: [` and `]`, behind the `members`:

```blood
Grant { via: ["sql.sqlite", "bsqlite"], source: .Blood, caps: [.Clock, .Fs, .Random, .Stdio] }
```

Then run `blood pkg lock` again. The first test takes about a minute to compile, and the next ones a few seconds. The file with the tests can use what is `priv` in
`main.blood`, except for names with a dot, such as the one of a layer `Notes.InSql`. Those have to be `pub`.

`sql.sqlite.Memory` differs from the databases on Cloudflare in a few ways. It has no limits, an `f64` takes 21.0, and `sql.tx` works even if your real database is a D1. It takes parameters
with names such as `:id`, which [the others refuse](#good-to-know). A batch that fails keeps what its first statements did. Where that matters, test in the
[real runtime](testing.md#in-the-real-runtime).

## Good to know

- A query can have 100 parameters. To insert many rows, put one `INSERT` for each into a batch, or use `sql.insert_many_chunked` with a limit of 100 in a Durable Object.
  `sql.insert_many` doesn't know that limit.
- In plain text, as in `sql.exec("DELETE FROM notes WHERE id = ?", [sql.int(1)])`, a parameter is `?` or `?1`. Names such as `:id` are refused.
- When a statement sets off a trigger, `exec()` counts the rows that the trigger changes on D1, but not in a Durable Object.
- In a batch on D1, give the columns of a query different names. Of two with the same name, only the last arrives.
- A Worker can have several databases. Provide each around the functions that use it.
- [Read replicas](https://developers.cloudflare.com/d1/best-practices/read-replication/) of D1 need its sessions, which this library doesn't have.
- For Postgres, the same functions run with [another layer](databases.md#postgres).
