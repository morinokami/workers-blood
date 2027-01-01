import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { afterEach, beforeEach, test, vi } from "vite-plus/test";
import { Event } from "../../src/runtime/event.js";
import { IMPORT_MODULE, Pool } from "../../src/runtime/instance.js";

// Without a limit, one that hangs would do so for minutes.
vi.setConfig({ testTimeout: 5000 });

afterEach(() => {
  vi.useRealTimers();
});

/** @type {any} */
const wasm = WebAssembly;

let instances = 0;
wasm.Instance = class extends WebAssembly.Instance {
  /** @param {ConstructorParameters<typeof WebAssembly.Instance>} args */
  constructor(...args) {
    super(...args);
    instances++;
  }
};
beforeEach(() => {
  instances = 0;
});

const I32 = 0x7f;
const number = (/** @type {number} */ value) => [0x41, value & 0x7f];
const text = (/** @type {string} */ value) => [value.length, ...Buffer.from(value)];
const section = (/** @type {number} */ id, /** @type {number[][]} */ ...parts) => [
  id,
  parts.flat().length,
  ...parts.flat(),
];

/** Calls a method of the event, waits for it when it returns a promise, and traps when it fails. */
const calling = (/** @type {number} */ name) => [
  [0, 1, name, 4, 0, 0, 0, 0, 0].flatMap(number),
  [0x10, 0, 0x22, 0],
  [...number(-2), 0x46, 0x04, I32, 0x10, 1, 0x05, 0x20, 0, 0x0b],
  [...number(0), 0x48, 0x04, 0x40, 0x00, 0x0b],
];
/** Calls a method of the event, and never waits for the promise that it returns. */
const starting = (/** @type {number} */ name) => [
  [4, 1, name, 4, 0, 0, 0, 0, 1].flatMap(number),
  [0x10, 0, 0x1a],
];
/**
 * A program that does `steps`.
 * @param {number[][]} steps
 */
const programOf = (...steps) => {
  const main = [[0], ...steps, [...number(0), 0x0b]].flat();
  return new wasm.Module(
    Uint8Array.from(
      [
        [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0],
        section(
          1,
          [3, 0x60, 9, ...Array(9).fill(I32), 1, I32],
          [0x60, 0, 1, I32],
          [0x60, 3, I32, I32, I32, 1, I32],
        ),
        section(
          2,
          [2],
          text(IMPORT_MODULE),
          text("call"),
          [0, 0],
          text(IMPORT_MODULE),
          text("wait"),
          [0, 1],
        ),
        section(3, [1, 2]),
        section(5, [1, 0, 1]),
        section(7, [2], text("main"), [0, 2], text("memory"), [2, 0]),
        section(10, [1, main.length], main),
        section(11, [1, 0, ...number(0), 0x0b], text("workmore")),
      ].flat(),
    ),
  );
};
// The names of the methods are `work` and `more`, and have four letters each.
const program = programOf(...calling(0), ...calling(4));

/** Has C code that runs before `main`, and traps when the clock doesn't show 0. */
const early = new wasm.Module(
  Uint8Array.from(
    [
      [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0],
      section(1, [3, 0x60, 0, 1, 0x7c], [0x60, 0, 0], [0x60, 3, I32, I32, I32, 1, I32]),
      section(2, [1], text(IMPORT_MODULE), text("now"), [0, 0]),
      section(3, [2, 1, 2]),
      section(5, [1, 0, 1]),
      section(
        7,
        [3],
        text("__wasm_call_ctors"),
        [0, 1],
        text("main"),
        [0, 2],
        text("memory"),
        [2, 0],
      ),
      section(
        10,
        [2, 18, 0],
        [0x10, 0, 0x44, ...Array(8).fill(0), 0x62, 0x04, 0x40, 0x00, 0x0b, 0x0b],
        [4, 0, ...number(0), 0x0b],
      ),
    ].flat(),
  ),
);

/** What Cloudflare waits for. @type {Promise<unknown>[]} */
const waited = [];

/**
 * @param {(event: Event) => unknown} work what Blood does about the event. For a promise, it waits
 * @param {AbortSignal} [signal]
 * @param {(event: Event) => unknown} [more] what it does after that
 */
function eventThat(work, signal, more = () => {}) {
  const ctx = { waitUntil: (/** @type {Promise<unknown>} */ promise) => waited.push(promise) };
  const event = new Event("fetch", { owner: "", env: {}, ctx });
  return Object.assign(event, { signal, work: () => work(event), more: () => more(event) });
}

const breaks = () => {
  throw new Error("this makes the program trap");
};

/** Resolves when the program waits for the `work` that calls this. */
const waiting = () => Promise.resolve();

/** What never comes. */
const forever = new Promise(() => {});

test("has an instance ready before the first event", async () => {
  const pool = new Pool(program);
  assert.equal(instances, 1);
  await pool.run(eventThat(() => {}));
  assert.equal(instances, 1);
});

test("runs nothing of a program before the first event", async () => {
  await assert.rejects(new Pool(early).run(eventThat(() => {})), /unreachable/);
  const pool = new Pool(early);
  vi.useFakeTimers({ now: 0 });
  await pool.run(eventThat(() => {}));
  // What comes before `main` only does so once.
  vi.setSystemTime(1);
  await pool.run(eventThat(() => {}));
});

test("keeps an instance after a handler failed, and drops it after a trap", async () => {
  const pool = new Pool(program);
  await assert.rejects(
    pool.run(eventThat((event) => event.fail("no such note"))),
    /BloodError: no such note/,
  );
  await pool.run(eventThat(() => {}));
  assert.equal(instances, 1);
  await assert.rejects(pool.run(eventThat(breaks)), /BloodTrap: unreachable/);
  await pool.run(eventThat(() => {}));
  assert.equal(instances, 2);
});

test("says nothing of a failure that the program doesn't wait for", async () => {
  /** @type {unknown[]} */
  const unhandled = [];
  const note = (/** @type {unknown} */ reason) => unhandled.push(reason);
  process.on("unhandledRejection", note);
  const fails = () => Promise.reject(new Error("nobody waits for this"));
  await new Pool(programOf(...starting(0), ...calling(4))).run(
    eventThat(fails, undefined, waiting),
  );
  // Node.js tells after everything else that is ready.
  await new Promise((resolve) => setImmediate(resolve));
  process.off("unhandledRejection", note);
  assert.deepEqual(unhandled, []);
});

test("never does what nobody waits for any more", async () => {
  const pool = new Pool(program);
  /** @type {string[]} */
  const done = [];
  const event = eventThat(() => done.push("work"), AbortSignal.abort(new Error("the client left")));
  event.atEnd(() => done.push("cleanup"));
  await assert.rejects(pool.run(event), /the client left/);
  assert.deepEqual(done, ["cleanup"]);
});

test("gives a handler some time when the client leaves after the answer", async () => {
  vi.useFakeTimers();
  const pool = new Pool(program);
  const client = new AbortController();
  /** @type {unknown[]} */
  const reasons = [];
  const event = eventThat(async () => {
    event.answered = true;
    event.cancel = (reason) => reasons.push(reason);
    await waiting();
    client.abort();
    vi.advanceTimersByTime(28_999);
    assert.deepEqual(reasons, []);
    vi.advanceTimersByTime(1);
  }, client.signal);
  await pool.run(event);
  assert.match(String(reasons), /^Error: the handler went on for 30 seconds after the answer/);
});

test("gives a handler the same time when the client left before the first wait", async () => {
  vi.useFakeTimers();
  const pool = new Pool(program);
  const client = new AbortController();
  const answers = eventThat(async (event) => {
    event.answered = true;
    client.abort(new Error("the client left"));
    await waiting();
    assert.equal(vi.getTimerCount(), 1);
    vi.advanceTimersByTime(29_000);
    await forever;
  }, client.signal);
  await assert.rejects(pool.run(answers), /the handler went on for 30 seconds after the answer/);
});

test("has a timer for the time after the answer only if the handler still waits for something", async () => {
  vi.useFakeTimers();
  const pool = new Pool(program);
  await pool.run(eventThat((event) => event.wrapUp()));
  assert.equal(vi.getTimerCount(), 0);
  const late = pool.run(
    eventThat(async (event) => {
      event.wrapUp();
      assert.equal(vi.getTimerCount(), 0);
      await waiting();
      assert.equal(vi.getTimerCount(), 1);
      vi.advanceTimersByTime(29_000);
      await forever;
    }),
  );
  await assert.rejects(late, /the handler went on for 30 seconds after the answer/);
  const answersLater = eventThat(async (event) => {
    await waiting();
    event.wrapUp();
    assert.equal(vi.getTimerCount(), 1);
  });
  await pool.run(answersLater);
  assert.equal(vi.getTimerCount(), 0);
  const waitsTwice = eventThat(
    (event) => (event.wrapUp(), Promise.resolve()),
    undefined,
    async () => {
      await waiting();
      assert.equal(vi.getTimerCount(), 1);
    },
  );
  await pool.run(waitsTwice);
});

test("stops where it waits when the client leaves, and listens for that only then", async () => {
  const pool = new Pool(program);
  const client = new AbortController();
  const listeners = () => getEventListeners(client.signal, "abort").length;
  const left = pool.run(
    eventThat(async () => {
      assert.equal(listeners(), 0);
      await waiting();
      assert.equal(listeners(), 1);
      client.abort(new Error("the client left"));
      await forever;
    }, client.signal),
  );
  await assert.rejects(left, /the client left/);
  assert.equal(listeners(), 0);
  await pool.run(eventThat(() => {}));
  assert.equal(instances, 2);
});

test("stops where it waits when the client left before that", async () => {
  const pool = new Pool(program);
  const client = new AbortController();
  const leaves = () => (client.abort(new Error("the client left")), forever);
  await assert.rejects(pool.run(eventThat(leaves, client.signal)), /the client left/);
});

test("forgets a client that got its answer", async () => {
  const pool = new Pool(program);
  const client = new AbortController();
  const listeners = () => getEventListeners(client.signal, "abort").length;
  await pool.run(eventThat(() => Promise.resolve(), client.signal));
  assert.equal(listeners(), 0);
  // Without a wait, nobody listened, and then it is too late.
  await pool.run(eventThat(() => {}, client.signal));
  const next = eventThat(async () => {
    await waiting();
    assert.equal(listeners(), 0);
  });
  await pool.run(next);
  client.abort();
  await pool.run(eventThat(() => {}));
  assert.equal(instances, 1);
});

test("doesn't hand on an instance that was cancelled after its last wait", async () => {
  const pool = new Pool(program);
  const cancelled = (/** @type {Event} */ event) => event.cancel(new Error("the time is up"));
  await pool.run(eventThat(() => Promise.resolve(), undefined, cancelled));
  await pool.run(eventThat(() => {}));
  assert.equal(instances, 2);
});

test("leaves the instance alone once the event is over", async () => {
  const pool = new Pool(program);
  const first = eventThat(() => {});
  await pool.run(first);
  for (const late of /** @type {const} */ (["cancel", "interrupt"])) {
    const next = eventThat(async () => {
      await waiting();
      first[late](new Error("this is for the first event"));
    });
    await pool.run(next);
  }
  assert.equal(instances, 1);
});

test("cleans up whatever became of the event, and keeps it alive without failing twice", async () => {
  const pool = new Pool(program);
  let cleanups = 0;
  for (const work of [() => {}, breaks, (/** @type {Event} */ event) => event.fail("no")]) {
    const event = eventThat(work);
    event.atEnd(() => cleanups++);
    await pool.run(event).catch(() => {});
  }
  assert.equal(cleanups, 3);
  assert.ok(waited.length >= 3);
  assert.ok((await Promise.allSettled(waited)).every(({ status }) => status === "fulfilled"));
});

test("can run for an event again, as it does for the rest of a batch", async () => {
  const pool = new Pool(program);
  /** @type {string[]} */
  const done = [];
  const event = eventThat(() => {
    event.atEnd(() => done.push("cleanup"));
    done.push("work");
  });
  for (let i = 0; i < 2; i++) await pool.run(event);
  assert.deepEqual(done, ["work", "cleanup", "work", "cleanup"]);
});

test("says what is missing without JavaScript Promise Integration", async () => {
  const { promising } = wasm;
  wasm.promising = undefined;
  try {
    await assert.rejects(
      new Pool(program).run(eventThat(() => {})),
      /needs JavaScript Promise Integration, .*: update the npm package wrangler/,
    );
  } finally {
    wasm.promising = promising;
  }
});
