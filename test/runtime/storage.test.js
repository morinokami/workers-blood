import assert from "node:assert/strict";
import { afterEach, test, vi } from "vite-plus/test";
import { storage } from "../../src/runtime/bindings/storage.js";
import { Event } from "../../src/runtime/event.js";

afterEach(() => {
  vi.useRealTimers();
});

test("ends a handler whose transaction takes too long", async () => {
  vi.useFakeTimers();
  const transaction = (/** @type {(txn: object) => Promise<unknown>} */ callback) => callback({});
  const event = new Event("fetch", { owner: "Memo", env: {}, ctx: { storage: { transaction } } });
  /** @type {unknown[]} */
  const reasons = [];
  event.cancel = (reason) => reasons.push(String(reason));
  await storage.begin(event);
  await storage.end(event, true);
  vi.advanceTimersByTime(60_000);
  assert.deepEqual(reasons, []);
  await storage.begin(event);
  vi.advanceTimersByTime(28_999);
  assert.deepEqual(reasons, []);
  // Cloudflare would start the object anew in one more second, and Blood would stay in memory.
  vi.advanceTimersByTime(1);
  assert.deepEqual(reasons, [
    "Error: a transaction took 30 seconds, and Cloudflare allows no more",
  ]);
  event.end();
});

test("undoes a transaction that begins when its event is already over", async () => {
  const beginning = Promise.withResolvers();
  const end = Promise.withResolvers();
  const transaction = async (/** @type {(txn: object) => Promise<unknown>} */ callback) => {
    await beginning.promise;
    await callback({}).then(
      () => end.resolve("kept"),
      () => end.resolve("undone"),
    );
  };
  const event = new Event("fetch", { owner: "Memo", env: {}, ctx: { storage: { transaction } } });
  void storage.begin(event);
  event.end();
  beginning.resolve(undefined);
  assert.equal(await end.promise, "undone");
});
