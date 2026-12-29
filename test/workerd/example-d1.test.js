import assert from "node:assert/strict";
import { beforeAll, test } from "vite-plus/test";
import { startWorker } from "./harness.js";

const server = await startWorker("examples/d1");

// These are the files that `cf d1 migrations apply` runs.
beforeAll(() => server.getWorker().applyD1Migrations("NOTES"));

/** @param {string} body */
const write = (body) => server.fetch("/notes", { method: "POST", body });

/** @param {string} path */
const texts = async (path) => {
  const notes = /** @type {{ text: string }[]} */ (await (await server.fetch(path)).json());
  return notes.map(({ text }) => text);
};

test("writes, finds and throws away notes", async () => {
  const written = await write("Buy milk");
  assert.equal(written.status, 201);
  const { id, text, written_at } = /** @type {Record<string, unknown>} */ (await written.json());
  assert.deepEqual([id, text], [1, "Buy milk"]);
  assert.match(String(written_at), /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
  const cups = "Wash the 'good' cups; then DROP them";
  await write(cups);

  assert.deepEqual(await texts("/notes"), [cups, "Buy milk"]);
  assert.deepEqual(await texts("/notes?search=milk"), ["Buy milk"]);
  assert.deepEqual(await texts(`/notes?search=${encodeURIComponent("'good' cups;")}`), [cups]);
  assert.deepEqual(await texts("/trash"), []);

  assert.equal((await server.fetch("/notes/1", { method: "DELETE" })).status, 204);
  assert.deepEqual(await texts("/notes?search=milk"), []);
  assert.deepEqual(await texts("/trash"), ["Buy milk"]);
});

test("tells the client what it did wrong", async () => {
  for (const path of ["/notes/1000", "/notes/x"]) {
    const missing = await server.fetch(path, { method: "DELETE" });
    assert.equal(missing.status, 404);
    assert.equal(await missing.text(), "there is no such note\n");
  }
  const empty = await write("");
  assert.equal(empty.status, 400);
  assert.equal(await empty.text(), "a note needs a text\n");
});
