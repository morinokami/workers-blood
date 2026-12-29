import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { setTimeout } from "node:timers/promises";
import { gunzipSync } from "node:zlib";
import { startWorker } from "./harness.js";

const server = await startWorker("test/fixtures/bridge", "ai.jsonc");

/** @param {string} path */
const text = async (path) => (await server.fetch(path)).text();

test("limits a client's rate", async () => {
  // On a computer, the count starts anew with every minute of the clock.
  const left = 60_000 - (Date.now() % 60_000);
  if (left < 5000) await setTimeout(left);
  const verdicts = [];
  for (let i = 0; i < 5; i++) verdicts.push(await text("/limited?who=ada"));
  assert.deepEqual(verdicts, ["true", "true", "true", "false", "false"]);
  assert.equal(await text("/limited?who=grace"), "true");
});

test("writes to Analytics Engine", async () => {
  assert.equal((await server.fetch("/record")).status, 204);
});

test("calls Workers AI, several times at once when that helps", async () => {
  const model = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
  assert.equal(await text("/ask"), `What is Blood? ${model} 100 1`);
  const answers = await (await server.fetch("/ask-all")).json();
  assert.deepEqual(answers, [`one ${model} 100 3`, `two ${model} 100 3`, `three ${model} 100 3`]);
});

test("passes streams on, in both directions", async () => {
  const words = await server.fetch("/tell");
  assert.equal(words.headers.get("content-type"), "text/event-stream");
  assert.equal(await words.text(), "data: one\n\ndata: two\n\ndata: three\n\n");

  const zipped = await server.fetch("/zipped", { method: "POST", body: "x".repeat(100_000) });
  const bytes = Buffer.from(await zipped.arrayBuffer());
  assert.ok(bytes.length < 1000);
  assert.equal(gunzipSync(bytes).toString(), "x".repeat(100_000));
});

test("keeps something between events when JavaScript holds it", async () => {
  const { CONFIG } = /** @type {any} */ (await server.getWorker().getEnv());
  await CONFIG.put("settings", '{"title":"One"}');
  assert.equal(await text("/title"), "One");
  await CONFIG.put("settings", '{"title":"Two"}');
  assert.equal(await text("/title"), "One");
});

test("knows its version", async () => {
  assert.equal(await text("/version"), "true");
});

test("passes requests on to the static assets", async () => {
  assert.equal(await text("/about.txt"), "A file from the public folder.\n");
  assert.equal((await server.fetch("/nothing.txt")).status, 404);
  // The files without their ending are Cloudflare's idea. Whoever asks for one with it is sent there.
  const { status, headers } = await server.fetch("/page.html", { redirect: "manual" });
  assert.deepEqual([status, headers.get("location")], [307, "/page"]);
  assert.equal(await text("/page"), "<p>A page from the public folder.</p>\n");
});
