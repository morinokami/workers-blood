import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { describeError } from "../../src/runtime/error.js";

test("knows which failures of a Durable Object may be tried again", () => {
  const isWorthIt = (/** @type {object} */ marks) =>
    describeError(Object.assign(new Error("no"), marks))[2];
  assert.equal(isWorthIt({ retryable: true }), true);
  assert.equal(isWorthIt({ retryable: true, overloaded: true }), false);
  assert.equal(isWorthIt({}), false);
});
