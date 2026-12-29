import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { startWorker } from "./harness.js";

const url = process.env.DATABASE_URL;
if (!url) {
  test("keeps a guestbook in Postgres", (t) =>
    t.skip("DATABASE_URL has to name a Postgres database for this"));
} else {
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_DB = url;
  const worker = await startWorker("examples/postgres");

  test("keeps a guestbook in Postgres", async () => {
    const name = `Ada ${process.pid} ${Date.now()}`;
    const sign = () =>
      worker.fetch("/", {
        method: "POST",
        body: JSON.stringify({ name, said: "It's 'me'; ünïcode" }),
      });
    const signed = await sign();
    assert.equal(signed.status, 201);
    const entry = /** @type {Record<string, unknown>} */ (await signed.json());
    assert.deepEqual({ ...entry, id: 0 }, { id: 0, name, said: "It's 'me'; ünïcode" });
    const entries = /** @type {unknown[]} */ (await (await worker.fetch("/")).json());
    assert.deepEqual(entries[0], entry);

    const again = await sign();
    assert.equal(again.status, 409);
    assert.equal(await again.text(), "this name is in the book already\n");
    assert.equal((await worker.fetch("/", { method: "POST", body: "{}" })).status, 400);
  });
}
