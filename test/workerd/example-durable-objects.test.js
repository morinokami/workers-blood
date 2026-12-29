import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { setTimeout } from "node:timers/promises";
import { eventually, startWorker } from "./harness.js";

const worker = await startWorker("examples/durable-objects");

/** @param {string} path */
async function text(path, method = "GET") {
  return (await worker.fetch(path, { method })).text();
}

test("counts for every path by itself", async () => {
  const counts = await Promise.all(Array.from({ length: 20 }, () => text("/apples", "POST")));
  assert.deepEqual(
    counts.map(Number).sort((a, b) => a - b),
    Array.from({ length: 20 }, (_, i) => i + 1),
  );
  assert.equal(await text("/apples"), "20\n");
  assert.equal(await text("/pears"), "0\n");
});

test("starts again when nobody has counted for five seconds", async () => {
  assert.equal(await text("/plums", "POST"), "1\n");
  await setTimeout(1000);
  const start = Date.now();
  assert.equal(await text("/plums", "POST"), "2\n");
  await eventually(async () => assert.equal(await text("/plums"), "0\n"));
  assert.ok(Date.now() - start > 4900);
});

test("refuses other methods", async () => {
  const response = await worker.fetch("/apples", { method: "DELETE" });
  assert.equal(response.status, 405);
  assert.equal(response.headers.get("allow"), "GET, POST");
});
