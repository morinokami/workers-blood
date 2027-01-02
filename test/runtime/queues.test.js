import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { queues } from "../../src/runtime/bindings/queues.js";

test("sends each message with its delay, and JSON as such unless that would round an integer", async () => {
  /** @type {unknown[]} */
  const calls = [];
  const queue = /** @type {any} */ ({
    sendBatch: async (/** @type {unknown[]} */ ...args) => calls.push(args),
  });
  const small = { a: [1, null, { b: "2" }] };
  const large = { a: [1, null, { b: 2n ** 53n }] };
  const text = "9007199254740993";
  await queues.send(queue, 5, "json", text, undefined, "json", small, 0, "json", large, 7);
  const messages = [
    { body: text, contentType: "json", delaySeconds: undefined },
    { body: small, contentType: "json", delaySeconds: 0 },
    { body: large, contentType: "v8", delaySeconds: 7 },
  ];
  assert.deepEqual(calls, [[messages, { delaySeconds: 5 }]]);
});
