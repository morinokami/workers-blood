import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { Spans } from "../../src/runtime/spans.js";

/** Stands for Cloudflare's `tracing`, and notes what is opened and ended within which span. */
function tracer({ isTraced = true } = {}) {
  /** @type {string[]} */
  const seen = [];
  /** @type {any} */
  let active = { name: "the event" };
  let count = 0;
  /** @type {any} */
  const tracing = {
    startSpan(/** @type {string} */ name) {
      seen.push(`${name} in ${active.name}`);
      const id = `${++count}`;
      return {
        name,
        isTraced,
        spanContext: () => ({ traceId: "trace", spanId: id, traceFlags: 1 }),
        setAttributes: (/** @type {object} */ attributes) =>
          seen.push(
            ...Object.entries(attributes).map(([key, value]) => `${name}: ${key}=${value}`),
          ),
        setStatus: (/** @type {{ code: string }} */ { code }) => seen.push(`${name} is ${code}`),
        end: () => seen.push(`${name} ends`),
      };
    },
    withActiveSpan(/** @type {unknown} */ span, /** @type {() => unknown} */ work) {
      const before = active;
      active = span;
      try {
        return work();
      } finally {
        active = before;
      }
    },
  };
  /** What `work` finds to be the active span. @param {Spans} spans @param {string} [id] */
  const activeIn = (spans, id) => spans.within(() => active.name, id);
  return { tracing, seen, activeIn };
}

/** The ID of a new span. @param {Spans} spans @param {[string, object?, string?]} span */
function begin(spans, ...[name, attributes = {}, parent]) {
  return /** @type {string} */ (spans.begin(name, /** @type {any} */ (attributes), parent)?.[1]);
}

test("puts what happens within the innermost span that is open", () => {
  const { tracing, seen, activeIn } = tracer();
  const spans = new Spans(tracing);
  assert.equal(activeIn(spans), "the event");
  const outer = begin(spans, "outer", { tea: "green" });
  const inner = begin(spans, "inner");
  assert.equal(activeIn(spans), "inner");
  assert.equal(activeIn(spans, outer), "outer");
  spans.end(inner, { left: 5 }, "error");
  assert.equal(activeIn(spans), "outer");
  assert.equal(activeIn(spans, inner), "outer");
  spans.end(outer, {}, "unset");
  assert.equal(activeIn(spans), "the event");
  assert.deepEqual(seen, [
    "outer in the event",
    "outer: tea=green",
    "inner in outer",
    "inner: left=5",
    "inner is error",
    "inner ends",
    "outer is unset",
    "outer ends",
  ]);
});

test("lets spans end in any order, and name their parent", () => {
  const { tracing, seen, activeIn } = tracer();
  const spans = new Spans(tracing);
  const first = begin(spans, "first");
  const second = begin(spans, "second");
  const third = begin(spans, "third", {}, first);
  assert.ok(seen.includes("third in first"));
  assert.deepEqual(spans.begin("fourth", {}, second)?.slice(0, 4), ["trace", "4", 1, second]);
  assert.deepEqual(spans.begin("fifth", {}, "not one of ours")?.[3], "4");
  spans.end(first, {}, "ok");
  spans.end(third, {}, "ok");
  assert.equal(activeIn(spans), "fifth");
  assert.equal(activeIn(spans, second), "second");
});

test("ends each span once, whatever becomes of the program", () => {
  const { tracing, seen, activeIn } = tracer();
  const spans = new Spans(tracing);
  const ended = begin(spans, "ended");
  spans.end(ended, {}, "ok");
  spans.end(ended, {}, "ok");
  begin(spans, "outer");
  begin(spans, "inner");
  spans.endAll();
  spans.endAll();
  assert.deepEqual(
    seen.filter((entry) => / (is|ends)/.test(entry)),
    ["ended is ok", "ended ends", "inner is error", "inner ends", "outer is error", "outer ends"],
  );
  assert.equal(activeIn(spans), "the event");
});

test("does without spans where nothing is traced", () => {
  const { tracing, activeIn } = tracer({ isTraced: false });
  const { withActiveSpan: _, ...older } = tracer().tracing;
  for (const spans of [new Spans(tracing), new Spans(older), new Spans()]) {
    assert.equal(spans.begin("nothing", {}), undefined);
    assert.equal(activeIn(spans), "the event");
    spans.endAll();
  }
});
