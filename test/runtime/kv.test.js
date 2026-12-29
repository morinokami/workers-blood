import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { kv } from "../../src/runtime/bindings/kv.js";

test("tells KV for how long to keep a value close to the Worker", async () => {
  /** @type {unknown[]} */
  const asked = [];
  const namespace = /** @type {any} */ ({
    get: async (/** @type {string} */ _key, /** @type {object} */ options) =>
      void asked.push(options),
    async getWithMetadata(/** @type {string} */ _key, /** @type {object} */ options) {
      asked.push(options);
      return { value: null, metadata: null };
    },
  });
  await kv.get(namespace, "a", 60);
  await kv.getWithMetadata(namespace, "a", 120);
  await kv.getStream(namespace, "a", 180);
  assert.deepEqual(asked, [
    { type: "arrayBuffer", cacheTtl: 60 },
    { type: "arrayBuffer", cacheTtl: 120 },
    { type: "stream", cacheTtl: 180 },
  ]);
});
