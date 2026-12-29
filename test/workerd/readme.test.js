import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { startWorker } from "./harness.js";

const server = await startWorker("test/fixtures/readme");

test("does what the README says", async () => {
  const { LINKS } = /** @type {any} */ (await server.getWorker().getEnv());
  await LINKS.put("/blood", "https://blood-lang.org");
  const found = await server.fetch("/blood", { redirect: "manual" });
  assert.deepEqual([found.status, found.headers.get("location")], [302, "https://blood-lang.org"]);
  const missing = await server.fetch("/java");
  assert.deepEqual([missing.status, await missing.text()], [404, "there is no such link\n"]);
});
