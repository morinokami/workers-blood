import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { afterEach, beforeEach, test, vi } from "vite-plus/test";
import { Event } from "../../src/runtime/event.js";
import { IMPORT_MODULE, Pool } from "../../src/runtime/instance.js";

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
const number = (/** @type {number} */ value) => [0x41, value];
const text = (/** @type {string} */ value) => [value.length, ...Buffer.from(value)];
const section = (/** @type {number} */ id, /** @type {number[][]} */ ...parts) => [
  id,
  parts.flat().length,
  ...parts.flat(),
];

// Calls the method `work` of the event, and traps when that throws.
const main = [
  [0],
  [0, 1, 0, "work".length, 0, 0, 0, 0, 0].flatMap(number),
  [0x10, 0],
  [...number(0), 0x48, 0x04, 0x40, 0x00, 0x0b],
  [...number(0), 0x0b],
].flat();
const program = new wasm.Module(
  Uint8Array.from(
    [
      [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0],
      section(1, [2, 0x60, 9, ...Array(9).fill(I32), 1, I32, 0x60, 3, I32, I32, I32, 1, I32]),
      section(2, [1], text(IMPORT_MODULE), text("call"), [0, 0]),
      section(3, [1, 1]),
      section(5, [1, 0, 1]),
      section(7, [2], text("main"), [0, 1], text("memory"), [2, 0]),
      section(10, [1, main.length], main),
      section(11, [1, 0, ...number(0), 0x0b], text("work")),
    ].flat(),
  ),
);

/** What Cloudflare waits for. @type {Promise<unknown>[]} */
const waited = [];

/**
 * @param {(event: Event) => void} work what Blood does about the event
 * @param {AbortSignal} [signal]
 */
function eventThat(work, signal) {
  const ctx = { waitUntil: (/** @type {Promise<unknown>} */ promise) => waited.push(promise) };
  const event = new Event("fetch", { owner: "", env: {}, ctx });
  return Object.assign(event, { signal, work: () => work(event) });
}

const breaks = () => {
  throw new Error("this makes the program trap");
};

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
  const event = eventThat(() => {
    event.answered = true;
    event.cancel = (reason) => reasons.push(reason);
    client.abort();
    vi.advanceTimersByTime(28_999);
    assert.deepEqual(reasons, []);
    vi.advanceTimersByTime(1);
  }, client.signal);
  await pool.run(event);
  assert.match(String(reasons), /^Error: the handler went on for 30 seconds after the answer/);
});

test("forgets a client that got its answer", async () => {
  const pool = new Pool(program);
  const client = new AbortController();
  await pool.run(eventThat(() => {}, client.signal));
  assert.equal(getEventListeners(client.signal, "abort").length, 0);
  client.abort();
  await pool.run(eventThat(() => {}));
  assert.equal(instances, 1);
});

test("doesn't hand on an instance whose client left at the very end", async () => {
  const pool = new Pool(program);
  const client = new AbortController();
  await pool.run(eventThat(() => client.abort(new Error("the first client left")), client.signal));
  await pool.run(eventThat(() => {}));
  assert.equal(instances, 2);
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
