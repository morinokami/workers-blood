import assert from "node:assert/strict";
import { afterEach, test, vi } from "vite-plus/test";
import { html } from "../../src/runtime/bindings/html.js";
import { BloodError } from "../../src/runtime/error.js";
import { Event } from "../../src/runtime/event.js";

afterEach(() => {
  vi.useRealTimers();
});

test("goes to the handler for its kind, class and method, and to no other", () => {
  const event = new Event("call", { owner: "Counter", env: {}, ctx: {} }, [1, "b"], "add");
  assert.equal(event.is("call", "Counter", "add"), event);
  for (const [kind, owner, method] of [
    ["fetch", "Counter", "add"],
    ["call", "", "add"],
    ["call", "Counter", ""],
  ]) {
    assert.equal(event.is(kind, owner, method), undefined);
  }
  assert.equal(event.isClass("durableObject", "Counter"), event);
  assert.equal(event.isClass("durableObject", "Other"), undefined);
  assert.deepEqual(event.details(), [1, "b"]);
});

test("remembers a failure without a stack that says nothing", () => {
  const event = new Event("scheduled", { owner: "", env: {}, ctx: {} });
  event.fail("no such note");
  assert.ok(event.failure instanceof BloodError);
  assert.equal(event.failure.stack, "BloodError: no such note");
});

test("says that only a request can be answered", () => {
  const event = new Event("queue", { owner: "", env: {}, ctx: {} });
  const nobody = /^Error: there is no request to answer here: /;
  for (const method of /** @type {const} */ (["answer", "respond", "stream"])) {
    assert.throws(() => event[method](200, []), nobody);
  }
  // This one has to say so before it begins to read the page.
  assert.throws(() => html.rewrite(event, 200, [], null, ["p"]), nobody);
});

test("cleans everything up once, whatever fails", async () => {
  const event = new Event("fetch", { owner: "", env: {}, ctx: {} });
  /** @type {string[]} */
  const done = [];
  event.atEnd(() => {
    done.push("throws");
    throw new Error("no");
  });
  event.atEnd(async () => {
    done.push("rejects");
    throw new Error("no");
  });
  event.atEnd(() => done.push("works"));
  event.atEnd(() => done.push("is taken back"))();
  event.end();
  event.end();
  event.atEnd(() => done.push("comes too late"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(done, ["throws", "rejects", "works", "comes too late"]);
});

test("has no timer that goes off when the event is over", () => {
  vi.useFakeTimers();
  const event = new Event("fetch", { owner: "", env: {}, ctx: {} });
  /** @type {string[]} */
  const done = [];
  event.after(1, () => done.push("in time"));
  event.after(1, () => done.push("called off"))();
  event.after(3, () => done.push("too late"));
  vi.advanceTimersByTime(2);
  event.end();
  event.after(1, () => done.push("later than the end"));
  vi.advanceTimersByTime(5);
  assert.deepEqual(done, ["in time"]);
});

test("ends a handler that goes on for too long after the answer, unless it is one of a Durable Object", () => {
  vi.useFakeTimers();
  /** @param {object} ctx @param {(event: Event) => void} work */
  const reasonFor = (ctx, work) => {
    /** @type {unknown} */
    let reason;
    const event = new Event("fetch", { owner: "", env: {}, ctx: /** @type {any} */ (ctx) });
    event.cancel = (why) => (reason = why);
    work(event);
    vi.advanceTimersByTime(28_999);
    assert.equal(reason, undefined);
    // Cloudflare would end it in one more second, without telling anybody.
    vi.advanceTimersByTime(1);
    return reason === undefined ? undefined : String(reason);
  };
  const twice = (/** @type {Event} */ event) => {
    event.wrapUp();
    event.wrapUp();
  };
  assert.match(
    reasonFor({}, twice) ?? "",
    /^Error: the handler went on for 30 seconds after the answer/,
  );
  assert.equal(
    reasonFor({}, () => {}),
    undefined,
  );
  assert.equal(reasonFor({ storage: {} }, twice), undefined);
  const isOver = (/** @type {Event} */ event) => {
    event.wrapUp();
    event.end();
    event.wrapUp();
  };
  assert.equal(reasonFor({}, isOver), undefined);
});
