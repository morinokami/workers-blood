import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { startWorker } from "./harness.js";

const worker = await startWorker("examples/router");

/** What the browser remembers. */
let cookie = "";

/**
 * @param {string} method
 * @param {string} path
 * @param {string} [body]
 */
async function send(method, path, body) {
  const response = await worker.fetch(path, { method, body, headers: { cookie } });
  for (const set of response.headers.getSetCookie()) cookie = set.split(";")[0];
  return response;
}

test("keeps the list in the browser", async () => {
  assert.deepEqual(await (await send("GET", "/items")).json(), []);
  await send("POST", "/items", "milk");
  assert.deepEqual(await (await send("POST", "/items", "crème; fraîche")).json(), [
    "milk",
    "crème; fraîche",
  ]);
  assert.deepEqual(await (await send("DELETE", "/items/milk")).json(), ["crème; fraîche"]);
  assert.deepEqual(await (await send("GET", "/items")).json(), ["crème; fraîche"]);
  await send("DELETE", `/items/${encodeURIComponent("crème; fraîche")}`);
  assert.deepEqual(await (await send("GET", "/items")).json(), []);
});

test("forgets the list", async () => {
  const response = await send("DELETE", "/items");
  assert.equal(response.status, 204);
  assert.deepEqual(response.headers.getSetCookie(), [
    "items=; Path=/; SameSite=Lax; Max-Age=0; Secure; HttpOnly",
  ]);
});

test("refuses what there is no route for", async () => {
  assert.equal((await send("GET", "/")).status, 404);
  const put = await send("PUT", "/items");
  assert.deepEqual([put.status, put.headers.get("allow")], [405, "GET, HEAD, POST, DELETE"]);
});
