import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { eventually, startWorker } from "./harness.js";

const worker = await startWorker("examples/queues");

/**
 * @param {string} path
 * @param {any} [init]
 */
async function get(path, init) {
  const response = await worker.fetch(path, init);
  return [response.status, await response.text()];
}

/** @param {unknown} order */
const place = (order) => get("/", { method: "POST", body: JSON.stringify(order) });

test("packs an order after it took it", async () => {
  assert.deepEqual(await place({ id: "7", item: "tea", count: 2 }), [
    202,
    "order 7 will be packed soon\n",
  ]);
  await eventually(async () => assert.deepEqual(await get("/7"), [200, "2 x tea\n"]));
  assert.deepEqual(await get("/"), [200, '["7"]']);
});

test("tries an order again that it can't pack", async () => {
  assert.equal((await place({ id: "8", item: "tea", count: 200 }))[0], 202);
  const failures = () =>
    worker.getLogs().filter(({ message }) => message.includes("there aren't 200 of tea"));
  await eventually(() => assert.equal(failures().length, 3));
  assert.match(failures()[2].message, /attempts: 3/);
  assert.deepEqual(await get("/8"), [404, "there is no parcel 8 yet\n"]);
});

test("refuses what isn't an order", async () => {
  assert.equal((await place({ item: "tea" }))[0], 400);
  assert.equal((await get("/", { method: "PUT" }))[0], 405);
});
