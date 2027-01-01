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

test("asks KV for many keys in few calls, which are all on their way at once", async () => {
  const valueOf = (/** @type {string} */ key) => `value of ${key}`;
  /** @type {unknown[]} */
  const asked = [];
  const namespace = /** @type {any} */ ({
    async get(/** @type {string | string[]} */ key, /** @type {object} */ options) {
      asked.push([typeof key === "string" ? key : key.length, options]);
      if (typeof key === "string") return valueOf(key);
      // KV's answer doesn't have to have every key.
      return new Map(key.filter((name) => name !== "gone").map((name) => [name, valueOf(name)]));
    },
  });
  assert.deepEqual(await kv.getMany(namespace, []), []);
  assert.deepEqual(asked, []);

  // It asks for none of them twice.
  const notes = Array.from({ length: 248 }, (_, i) => `note:${i}`);
  const keys = ["7", "gone", ...notes, "7", "gone", "note:0"];
  const options = { type: "text", cacheTtl: 60 };
  const values = kv.getMany(namespace, keys, 60);
  assert.deepEqual(asked.splice(0), [
    [100, options],
    [100, options],
    [49, options],
    ["7", options],
  ]);
  assert.deepEqual(await values, keys.map(valueOf));
  assert.deepEqual(asked, [["gone", options]]);
});
