import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { queues } from "../../src/runtime/bindings/queues.js";

test("sends JSON as such, unless that would round an integer", async () => {
  /** @type {unknown[]} */
  const calls = [];
  const queue = /** @type {any} */ ({
    sendBatch: async (/** @type {unknown[]} */ ...args) => calls.push(args),
  });
  const small = { a: [1, null, { b: "2" }] };
  const large = { a: [1, null, { b: 2n ** 53n }] };
  await queues.send(queue, 5, "json", "9007199254740993", "json", small, "json", large);
  const messages = [
    { body: "9007199254740993", contentType: "json" },
    { body: small, contentType: "json" },
    { body: large, contentType: "v8" },
  ];
  assert.deepEqual(calls, [[messages, { delaySeconds: 5 }]]);
});
