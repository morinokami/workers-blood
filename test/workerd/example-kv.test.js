import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { startWorker } from "./harness.js";

const worker = await startWorker("examples/kv");

test("stores, follows, lists and deletes links", async () => {
  const put = await worker.fetch("/blood", { method: "PUT", body: "https://blood-lang.org" });
  assert.equal(put.status, 201);
  assert.equal(await put.text(), "blood now leads to https://blood-lang.org\n");

  const get = await worker.fetch("/blood", { redirect: "manual" });
  assert.equal(get.status, 302);
  assert.equal(get.headers.get("location"), "https://blood-lang.org");

  assert.deepEqual(await (await worker.fetch("/")).json(), ["blood"]);
  assert.equal((await worker.fetch("/blood", { method: "DELETE" })).status, 204);

  const missing = await worker.fetch("/blood");
  assert.equal(missing.status, 404);
  assert.equal(await missing.text(), "there is no link called blood\n");
});

test("refuses what it can't use", async () => {
  assert.equal((await worker.fetch("/x", { method: "PUT", body: "ftp://x" })).status, 400);
  const patch = await worker.fetch("/x", { method: "PATCH" });
  assert.equal(patch.status, 405);
  assert.equal(patch.headers.get("allow"), "GET, PUT, DELETE");
});
