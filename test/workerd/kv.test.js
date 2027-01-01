import assert from "node:assert/strict";
import { beforeEach, test } from "vite-plus/test";
import { startWorker } from "./harness.js";

const server = await startWorker("test/fixtures/kv");

/** @returns {Promise<{ NOTES: KVNamespace, OTHER: KVNamespace }>} */
const env = async () => /** @type {any} */ (await server.getWorker().getEnv());

/** Rejects with what the Worker fails with. @param {string} path */
const run = async (path) => (await server.getWorker().fetch(path)).text();

beforeEach(async () => {
  const { NOTES } = await env();
  await Promise.all((await NOTES.list()).keys.map(({ name }) => NOTES.delete(name)));
});

for (const name of ["stores", "reads_many", "starts", "lists", "metadata", "expires", "refuses"]) {
  test(`does what the memory layer does: ${name}`, async () =>
    assert.equal(await run(`/${name}`), "done"));
}

test("doesn't take an integer for another one", async () => {
  const { NOTES } = await env();
  await NOTES.put("from elsewhere", "", { metadata: { id: 2 ** 53 - 1 } });
  assert.equal(await run("/author"), "Option.Some { value: Author { id: 9007199254740991 } }");
  // It could be 2^53 + 1 in KV, for all that a Worker can know.
  await NOTES.put("from elsewhere", "", { metadata: { id: 2 ** 53 } });
  await assert.rejects(
    run("/author"),
    /the metadata isn't the expected JSON: .*field `id`: expected u64/,
  );
});
