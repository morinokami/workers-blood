import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { eventually, startWorker } from "./harness.js";

const server = await startWorker("test/fixtures/tail", "noisy.jsonc");

/** @param {string} key */
async function kept(key) {
  const { FAILURES } = /** @type {any} */ (await server.getWorker("tail").getEnv());
  // The Worker hears of an event after it is over.
  return eventually(async () => {
    const { keys } = await FAILURES.list({ prefix: key });
    assert.ok(keys.length > 0, `nothing is kept about ${key}`);
    return FAILURES.get(keys[0].name);
  });
}

test("hears of the requests, logs and exceptions of another Worker", async () => {
  const noisy = server.getWorker("noisy");
  const started = Date.now();
  assert.equal((await noisy.fetch("/fine")).status, 202);
  assert.equal(await kept("ok log"), '["asked for",{"path":"/fine"}]');
  assert.equal(await kept("status"), "202");
  const began = Date.parse(await kept("began"));
  assert.ok(began >= started && began <= Date.now(), `${began}`);
  assert.equal((await noisy.fetch("/broken")).status, 202);
  // On a computer, workerd doesn't know the name of the other Worker.
  assert.equal(await kept("somebody 20"), "TypeError: this is broken");
  assert.match(await kept("stack"), /noisy\.js:\d+/);
});
