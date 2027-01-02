# Workflows

A [workflow](https://developers.cloudflare.com/workflows/) is a function that can take weeks. Cloudflare keeps what each of its steps returned, tries a step
that failed again, and lets the function sleep or wait for an event while nothing of it runs. That is for work that has to come to its end whatever happens
meanwhile, such as a sign-up or an order.

`cloudflare.config.ts` has two names for the workflow: `Signup`, under which `main` defines it, and `signups`, by which Cloudflare knows it. The second one has to be different for
every workflow in your account. `MAIL` is for the [mail](email.md#sending-mail) that this one sends:

```ts
env: { MAIL: bindings.sendEmail() },
exports: { Signup: exports.workflow({ name: "signups" }) },
```

```blood
priv const SIGNUPS: workers.Workflow = workers.workflow("Signup")
priv const MAIL: workers.Email.Binding = workers.email("MAIL")

@derive(std.Json, Eq, Show)
priv struct Signup { address: str, card: str }

priv fn sign_up(run: workers.Workflow.Run) needs { workers.Live } fails { workers.Error } {
    let signup: Signup = run.params()?
    if !confirmed(run)? { return }
    let receipt: str = run.do("charge", retries: 10, timeout: std.time.seconds(30)) { try charge(signup.card, run.id) }?
    run.command("welcome") { try mail(signup.address, "Welcome! Your receipt has the number $receipt.") }?
    run.sleep("a week", std.time.seconds(7 * 24 * 60 * 60))?
    run.command("ask") { try mail(signup.address, "How do you like it so far?") }?
}
```

```blood
priv fn mail(to: str, text: str) needs { workers.Email } fails { workers.Error } {
    let _ = MAIL.send(from: .new("hello@example.com"), to: [.new(to)], subject: "Your account", text: .Some("$text"))?
}
```

`main` gives the function its name:

```blood
workers.define_workflow("Signup") { run => try sign_up(run) }
```

`create` starts an instance of the workflow. Its parameters can be anything that has a JSON form, and are `std.json.Value.Null` when there is nothing to say:

```blood
let instance = SIGNUPS.create(req.json<Signup>()?)?
workers.Response.text(instance.id, status: 202)
```

Another Worker needs a binding, which says whose workflow it is. There, `workers.workflow("SIGNUPS")` finds it:

```ts
env: {
  SIGNUPS: bindings.workflow({ name: "signups", worker: "newsletter", exportName: "Signup" }),
},
```

## What belongs in a step

No function stays in memory for a week. Cloudflare **runs yours again from the beginning**, and the steps that are done only return their results. So:

- Everything that has an effect belongs in a step, or it happens again. So does everything that can come out differently the next time, such as the time, random
  bytes, or what a database says. The function has to go the same way whenever it runs.
- Cloudflare knows a step by its name, and by its order among the steps with the same name. A name must not have anything in it that changes.
- Only the result of a step is kept. What its closure does to a variable outside is lost the next time.
- Start [several things at once](concurrency.md) in the step that waits for them, so that another attempt makes the calls again. What was started outside has its result only
  once, and an attempt after that fails.

`run.do` returns what the closure returned, as `step.do` does in JavaScript. A step without a result is a `run.command`. The compiler notices when you
take the wrong one: with `no impl of std.Json for ()` it asks for `command`, and with `no impl of workers.Outcome for std.Result<…>` for `do`. Work that
can't fail has to say so:

```blood
let now: i64 = run.do("now") { Result<i64, workers.Error>.Ok(std.sys.Clock.wall().ns) }?
```

[A newsletter](../examples/workflows) that waits until its readers have confirmed their address is a complete example.

## When a step fails

Cloudflare tries it again: five times, after 10, 20, 40, 80 and 160 seconds, unless `retries`, `retry_delay` and `backoff` say otherwise. An attempt can take 10
minutes, or as long as `timeout` says. After the last attempt the step fails, and with it the workflow. With `try` before `run.do` the workflow can go on.

An attempt that failed may have done its work all the same, when only the answer got lost. So tell the other side that it is the same piece of work, for example
with the ID of the instance:

```blood
/// Charges the card, and returns the number of the receipt.
priv fn charge(card: str, id: str) -> str needs { workers.Fetch, workers.Streams } fails { workers.Error } {
    let request = workers.Request.post("https://payments.example.com/").with_json(card)
    // The server takes the money once for each key, however often it is asked.
    let response = workers.fetch(request.with_header("idempotency-key", id))?
    if response.status == 402 { fail workers.Error.non_retryable("the card was declined") }
    if !response.is_ok() { fail workers.Error { message: "the payment server answered ${response.status}" } }
    response.body.text()?
}
```

`workers.Error.non_retryable` ends the step without another attempt. Whatever a step fails with, the workflow only gets the text of it. When it has to decide by
the reason, let the step return the reason as its result.

In a step, `run.attempt()` is the number of the attempt, beginning with 1. Within `run.do("rate") { try rate(run) }`, this function asks another server after three
failures:

```blood
/// What a euro costs.
priv fn rate(run: workers.Workflow.Run) -> str needs { workers.Live } fails { workers.Error } {
    let server = if run.attempt() <= 3 { "https://rates.example.com" } else { "https://backup.example.com" }
    let response = workers.fetch(.get("$server/euro"))?
    if !response.is_ok() { fail workers.Error { message: "$server answered ${response.status}" } }
    response.body.text()?
}
```

Compare the number with `<=` or `>`, and not with `==`: it can skip one, when an attempt takes much longer than its `timeout`.

## Waiting for an event

`run.wait_for_event` waits until somebody sends the instance an event of this type, for 24 hours unless `timeout` says otherwise. When none comes in time, it fails with a
`WorkflowTimeoutError`:

```blood
/// Whether the address was confirmed within a day.
priv fn confirmed(run: workers.Workflow.Run) -> bool needs { workers.Workflows } fails { workers.Error } {
    match try run.wait_for_event<bool>("the confirmation", type: "confirmed", timeout: std.time.seconds(24 * 60 * 60)) {
        .Ok(answer) => answer
        .Err(workers.Error { name: "WorkflowTimeoutError", .. }) => false
        .Err(e) => fail e
    }
}
```

Whoever knows the ID of the instance can send one, with anything that has a JSON form. An event that comes too early isn't lost:

```blood
SIGNUPS.get(req.query("id") ?? "").send_event("confirmed", true)?
```

To wait without an event, there is `run.sleep(name, duration)`, as in the example above, and `run.sleep_until(name, at)`, which takes a date and time. That has to be in the
future when the workflow first gets there.

## Starting on a schedule

With `schedules`, Cloudflare creates an instance at each of these times, which are in UTC:

```ts
exports: { Report: exports.workflow({ name: "reports", schedules: ["0 6 * * *"] }) },
```

`run.schedule` has the schedule that the instance was created for, and is `.None` when `create` made it:

```blood
/// Mails what was sold in the 24 hours before the schedule, or before somebody asked for it.
priv fn report(run: workers.Workflow.Run) needs { workers.Live } fails { workers.Error } {
    let until = if run.schedule is .Some(schedule) { schedule.scheduled_time } else { run.timestamp }
    let sales: str = run.do("add up") { try sales_until(until) }?
    run.command("mail") { try mail("ada@example.com", sales) }?
}
```

- `schedule.cron` says which one it was, when there are several.
- `schedule.scheduled_time` and `run.timestamp` stay the same when Cloudflare runs the function again, so you can use them outside of a step. The clock belongs in one.
- Nobody gives such an instance parameters. Only read `run.params` when `run.schedule` is `.None`.
- `schedules` need Cloudflare's paid plan, and without it the deployment fails. On the free one, `create` the instance in
  [`workers.on_scheduled`](classes.md#cron-triggers), with `event.scheduled_time.ns` as its parameter if it has to know the time.
- `cf dev` creates no instances on a schedule. To try the workflow there, `create` one.

## Looking after instances

| Function                                     | What it does                                                                                                                                                    |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SIGNUPS.create(params, id: .Some(id))`      | Starts an instance with an ID of your choice. It fails with status 409 when there is one with that ID already                                                   |
| `SIGNUPS.get(id)`                            | The instance with this ID. When there is none, whatever you do with it fails with status 404                                                                    |
| `instance.status()`                          | Its `state`, the `output` that the workflow set with `run.set_output(value)`, and the `error` that it failed with. `status.output_json<T>()` decodes the output |
| `instance.pause()`, `instance.resume()`      | Lets it stop before its next step, and go on                                                                                                                    |
| `instance.terminate()`, `instance.restart()` | Ends it at once, and has it start from the beginning                                                                                                            |

While `cf dev` runs, `http://localhost:8787/cdn-cgi/local/explorer/workflows/signups` lists the instances on your computer, and shows what each of them did, step by step. The menu
of this [Local Explorer](https://developers.cloudflare.com/workers/local-development/local-explorer/) has no workflow without a binding, but the address works. For the instances on
Cloudflare, there are `npx cf workflows instances list --workflow-name signups` and `npx cf workflows instances get <ID> --workflow-name signups`.

## Testing

In `workers.Memory`, an instance does nothing until the test hands it to your function. `Payments` is a layer that answers in place of the payment server, as on
the page about [testing](testing.md):

```blood
test "charges and welcomes whoever confirms the address" {
    provide { workers.Memory } {
        provide { Payments } {
            let instance = SIGNUPS.create(Signup { address: "ada@example.com", card: "4242" })?
            instance.send_event("confirmed", true)?
            sign_up(workers.Workflows.Memory.created(SIGNUPS)[0])?
            let texts = [mail.text.clone() ?? "" for mail in workers.Email.Memory.sent(MAIL)]
            assert texts == ["Welcome! Your receipt has the number r-2.", "How do you like it so far?"]
        }
    }
}
```

A step that fails is tried again at once there, a sleep takes no time, and an event has to be sent before the function waits for it. The function doesn't start
again in between, so such a test doesn't notice what should be in a step and isn't.

To test what an instance does on a schedule, give its run one: `workers.Workflow.Run { schedule: .Some(schedule), ..run.clone() }`.

## Good to know

- Parameters, the results of steps and the payloads of events can have 1 MiB each, as JSON. Put something larger into KV or R2, and hand on its key.
- Steps come one after the other. Don't do one inside another.
- `set_output` fails when the output has an integer past 2^53. Write such an integer as text. Everywhere else, 64-bit integers stay exact.
- An instance that starts within seconds of the first deployment can end with the error `Worker not found.` Start another one.
- Cloudflare forgets an instance some days after its end. From then on, its ID can be used again. [Its
  limits](https://developers.cloudflare.com/workflows/reference/limits/) say when, and how many steps an instance can have.
- `cf dev` runs workflows on your computer, and is less strict: it takes an event for an instance that is over, for example. It is stricter with
  `run.sleep_until`, which fails there when the function runs again after that time. An instance that sleeps while you stop `cf dev` doesn't wake up after the next start until
  somebody sends it an event.
- Rollbacks, batches of instances and steps at the same time, which Cloudflare's API for JavaScript has, are missing here.
