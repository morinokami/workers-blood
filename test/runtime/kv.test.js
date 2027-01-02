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

test("reads keys alone when Cloudflare refuses them together, because a value isn't text", async () => {
  const notText =
    "KV GET_BULK failed: 400 At least one of the requested keys corresponds to a non-text value";
  const tooLarge = "KV GET_BULK failed: 413 Total size of request exceeds the limit of 25MB";
  /** @type {unknown[]} */
  const asked = [];
  /**
   * A namespace that refuses several keys when "raw" is one of them.
   * @param {(key: string) => string} valueOf
   * @returns {any}
   */
  const namespaceWith = (valueOf, refusal = notText) => {
    /** @param {string | string[]} key @param {(key: string) => unknown} found */
    const read = async (key, found) => {
      asked.push(typeof key === "string" ? key : key.length);
      if (typeof key === "string") return found(key);
      if (key.includes("raw")) throw new Error(refusal);
      return new Map(key.map((name) => [name, found(name)]));
    };
    return {
      get: (/** @type {string | string[]} */ key) => read(key, valueOf),
      getWithMetadata: (/** @type {string | string[]} */ key) =>
        read(key, (name) => ({ value: valueOf(name), metadata: name })),
    };
  };

  // Only those that were asked for together with it.
  const valueOf = (/** @type {string} */ key) => (key === "raw" ? "\u{FFFD}" : `value of ${key}`);
  const namespace = namespaceWith(valueOf);
  const keys = [...Array.from({ length: 100 }, (_, i) => `note:${i}`), "a", "raw", "b"];
  assert.deepEqual(await kv.getMany(namespace, keys), keys.map(valueOf));
  assert.deepEqual(asked.splice(0), [100, 3, "a", "raw", "b"]);
  assert.deepEqual(
    await kv.getManyWithMetadata(namespace, ["a", "raw"]),
    ["a", "raw"].flatMap((key) => [valueOf(key), JSON.stringify(key)]),
  );
  assert.deepEqual(asked.splice(0), [2, "a", "raw"]);

  // KV has a limit for what they have together, but refuses them before it looks at that.
  const half = "x".repeat(13 * 1024 * 1024);
  const large = namespaceWith(() => half);
  for (const many of /** @type {const} */ (["getMany", "getManyWithMetadata"])) {
    assert.equal((await kv[many](large, ["raw"]))[0], half);
    await assert.rejects(kv[many](large, ["a", "raw"]), new Error(tooLarge));
  }
  asked.splice(0);

  // Any other refusal is one for whoever asked.
  const refusing = namespaceWith(valueOf, tooLarge);
  await assert.rejects(kv.getMany(refusing, ["a", "raw"]), new Error(tooLarge));
  assert.deepEqual(asked, [2]);
});
