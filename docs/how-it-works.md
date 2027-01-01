# How it works

You don't need any of this to write a Worker. It is for the curious, and for people who want to add to this library.

## One run of `main` for each event

Cloudflare starts a Worker for an event: a request, a cron trigger, a call from another Worker, an alarm. A Worker in Blood
runs its `main` from the beginning for each of them, in an instance of the WebAssembly program that no other event uses at
the same time.

`main` lists what the Worker handles:

```blood
pub fn main() {
    provide { workers.Live } {
        workers.on_fetch { req => try handle(req) }
        workers.on_scheduled { event => try tick(event) }
    }
}
```

Each `on_*` function asks JavaScript whether the event is its own. If it is, the handler runs. If not, the function returns and
the next one asks.

That is also how the build finds out what to export. `workers-blood build` runs the finished program's `main` once in Node, with
a listener in the place of an event. The listener writes down what it is asked. It says no to every event, but yes to every
class, to hear which methods that has. So the names of handlers, classes and methods are in one place, the Blood code, and
`build/index.js` always agrees with it.

## Between Blood and JavaScript

A program imports seven functions, from a module called `workers-blood/1`:

| Import                   | What it does                                                          |
| ------------------------ | --------------------------------------------------------------------- |
| `call`                   | Calls a method, reads or sets a property, or makes a new object       |
| `wait`                   | Waits for the promise that the last `call` returned                   |
| `take`                   | Copies the last result into the program's memory                      |
| `release`                | Lets go of an object                                                  |
| `now`, `random`, `sleep` | The clock and the random bytes of Blood's standard library call these |

Blood refers to JavaScript objects by number. A table that belongs to the event says which number is which object, and goes
away with the event. Arguments cross in a compact binary form that both sides know (`pkg/workers/value.blood` and
`src/runtime/codec.js`), next to a payload for large text or bytes, which is copied once. A result is a number, bytes, JSON, or a
value in that same binary form.

Nothing in this is about a particular binding. `src/runtime/host.js` lists a few JavaScript functions for each binding, which
Blood calls by name. With `workers.Js` you can [call anything else in JavaScript](javascript.md) the same way.

## Waiting without `await`

When a call returns a promise, Blood calls `wait`. The runtime uses JavaScript Promise Integration (JSPI), a part of WebAssembly
that suspends the whole stack of the program until the promise settles. In Blood that looks like any function that takes a
while to return. The Worker's thread is free in the meantime, and handles other events.

workerd, the runtime of Workers, has had JSPI since May 2025, without a compatibility flag, and it works on Cloudflare's network too. Cloudflare's
documentation doesn't mention it yet, but its Python Workers depend on it: their
[`run_sync`](https://developers.cloudflare.com/workers/languages/python/packages/flask/) waits for a promise in the same way. So does an
[experimental preview for Rust](https://blog.cloudflare.com/rust-workers-emscripten-target/).

## Why events don't share an instance

A suspended program keeps part of its stack in WebAssembly memory. If a second event used the same instance meanwhile, its
frames would go right below those of the first. When the first one continues and calls a function, it writes over the frames of
the second, which can belong to another visitor. Blood notices when a program goes on out of turn, and traps. That protects the
data, but every event of the instance fails.

So the runtime has a pool of instances. An event takes an idle one, or a new one when there is none, and gives it back at the end.
A new instance costs tens of microseconds, because the program is compiled only once. Only the first one takes longer, so it is made
when the Worker is loaded, before there is an event. The pool keeps at most 16 idle ones, and drops those whose memory grew past
4 MiB. It has no upper limit on running ones: an event that waits for another event's instance would wait on something that belongs
to a different request, and Cloudflare ends events that do that.

`test/workerd/load.test.js` checks this with 200 requests that overlap at random, and checks the test itself on a Worker that shares
one instance, where they fail. On Cloudflare's network, the answers were all right too. That was with an earlier version of Blood,
which didn't notice yet when a program went on out of turn, so a shared instance gave wrong answers there.

By default, every instance starts with at least 320 KiB of memory, and 256 KiB of that are its stack. `--stack` changes both: with `--stack 128`, it is at least 192 KiB.

## When something goes wrong

A failure that a handler returns ends up in the event. For a request, that is a response with the error's status, or an error in the
Worker's logs and metrics when the status is 500 or more. Other events reject, so that Cloudflare tries them again where it does
that.

A bug such as an index out of bounds traps. The program can't go on after that, and neither can its instance, so the runtime throws the
instance away. It reads from the program's memory why it trapped, and the log says for example
`bounds_check in app.handle`. The next event isn't affected.

When the client of a Worker disconnects before there is an answer, the runtime throws an exception where Blood waits, and drops the
instance. It hears of that from the signal of the request, which needs a recent [compatibility date](limits.md#the-compatibility-date).
Without that, the suspended program would stay in memory for as long as the Worker does. Blood code can't catch this exception.
Whatever has to happen even then belongs after `workers.send`, or in a queue or a Durable Object, whose handlers run to their end.
When such an object answers a client that is gone, writing to the body fails, and a WebSocket is closed.

Other things end the same way: a handler that is still busy almost 30 seconds after the answer, a transaction or an `on_start` that takes as long,
and a workflow that somebody pauses or terminates. Cloudflare would soon drop all of these without a word.

## Callbacks

Some functions in JavaScript take a callback and wait for it, such as `storage.transaction` and the `step.do` of a workflow. JavaScript can't call into a suspended program,
for the reason above. So Blood and JavaScript take turns: Blood starts the call and waits until the callback is called, does the
callback's work itself, hands over the result, and waits for the call to end. `src/runtime/turns.js` has the details.

## Adding a binding

A binding is a service in `pkg/workers`, with a layer that calls JavaScript and one that works in memory for tests, and a few
functions in `src/runtime/bindings`. `kv.blood` and `kv.js` are a good example to follow. Cloudflare's documentation leaves
things out, so begin by trying in workerd what the functions do with odd input. Then:

- add both layers to `Live` and `Memory` in `pkg/workers/live.blood`, and the real one to the list of layers in `main` of
  `test/fixtures/compat`, which has to provide all of `workers.Live`
- add the JavaScript functions to `src/runtime/host.js`, and test in `test/runtime` what they decide by themselves
- test the memory layer in `pkg/workers/<name>_tests.blood`
- test the real thing in `test/workerd`, with a Worker in `test/fixtures` or `examples`. A new one goes into the `members` of
  `workspace.blood` too: without that, it doesn't build, and `vp run check` doesn't see it. KV and R2 have a `contract.blood`
  in theirs: it says what a binding does, and runs both in memory and in workerd
- write a page in `docs`, and put the calls next to those of JavaScript in `docs/from-javascript.md`. The code on both comes
  from `test/fixtures/docs`, where it compiles
- use all of it in `test/fixtures/compat`, with its options and without them. That tells when a later change would break the
  programs of others. `vp test test/compat.test.js` names the functions, types, services and layers that are still missing
  there. It doesn't look for fields, variants or operations

One more function for a binding goes to the same places. Give its operation a body in the service, so that layers in the
programs of others still have all that they need. Where it only does in another way what an operation did before, as `start_get` does
for `get`, seal it with `priv`, and let its body return `.None`: then `..` in a layer doesn't hand it on, and the function that
calls it asks the layer's own `get`.
