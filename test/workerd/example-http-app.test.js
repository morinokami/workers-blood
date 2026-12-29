import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { startWorker } from "./harness.js";

const worker = await startWorker("examples/http-app");

/** @param {string} body */
const add = (body) => worker.fetch("/notes", { method: "POST", body });

test("adds, shows, lists and deletes notes", async () => {
  const added = await add('{"text":"Buy garlic"}');
  assert.equal(added.status, 201);
  const note = /** @type {any} */ (await added.json());
  assert.equal(note.text, "Buy garlic");
  assert.deepEqual(await (await worker.fetch(`/notes/${note.id}`)).json(), note);
  assert.deepEqual(await (await worker.fetch("/notes")).json(), [note.id]);
  assert.equal((await worker.fetch(`/notes/${note.id}`, { method: "DELETE" })).status, 204);
  assert.deepEqual(await (await worker.fetch("/notes")).json(), []);
});

test("refuses what it can't use", async () => {
  const missing = await worker.fetch("/notes/none");
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { title: "Not Found", status: 404 });
  assert.equal((await add('{"title":"Buy garlic"}')).status, 422);
  const put = await worker.fetch("/notes", { method: "PUT" });
  assert.deepEqual([put.status, put.headers.get("allow")], [405, "GET, HEAD, POST"]);
});

test("answers 503 when KV fails, and logs why", async () => {
  // KV takes keys of up to 512 bytes.
  assert.equal((await worker.fetch(`/notes/${"x".repeat(513)}`)).status, 503);
  assert.match(
    worker
      .getLogs()
      .map(({ message }) => message)
      .join("\n"),
    /KV: .*512/,
  );
});
