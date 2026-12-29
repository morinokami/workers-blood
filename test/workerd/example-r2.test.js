import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { startWorker } from "./harness.js";

const worker = await startWorker("examples/r2");

test("stores, lists, sends and deletes files", async () => {
  const body = "0123456789";
  const headers = { "content-type": "text/plain" };
  const put = await worker.fetch("/my%20notes.txt", { method: "PUT", body, headers });
  assert.equal(put.status, 201);
  assert.equal(await put.text(), "my notes.txt is stored\n");
  assert.deepEqual(await (await worker.fetch("/")).json(), ["my notes.txt"]);

  const get = await worker.fetch("/my%20notes.txt");
  assert.equal(get.headers.get("content-type"), "text/plain");
  assert.equal(await get.text(), body);

  const etag = String(get.headers.get("etag"));
  const unchanged = await worker.fetch("/my%20notes.txt", { headers: { "if-none-match": etag } });
  assert.equal(unchanged.status, 304);
  const part = await worker.fetch("/my%20notes.txt", { headers: { range: "bytes=-3" } });
  assert.deepEqual([part.status, await part.text()], [206, "789"]);

  assert.equal((await worker.fetch("/my%20notes.txt", { method: "DELETE" })).status, 204);
  assert.equal((await worker.fetch("/my%20notes.txt")).status, 404);
});

test("refuses what it can't use", async () => {
  const post = await worker.fetch("/x", { method: "POST" });
  assert.equal(post.status, 405);
  assert.equal(post.headers.get("allow"), "GET, HEAD, PUT, DELETE");
});
