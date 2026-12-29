import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import { text } from "node:stream/consumers";
import { test } from "vite-plus/test";
import { eventually, startWorker } from "./harness.js";

const server = await startWorker("test/fixtures/routing");

/**
 * Asks for the path as it is. `fetch` would tidy it up first.
 * @param {string} path
 * @param {http.RequestOptions} [options]
 */
async function get(path, options) {
  const { hostname, port } = (await server.listen()).url;
  const request = http.request({ hostname, port, path, ...options }).end();
  const [response] = /** @type {[http.IncomingMessage]} */ (await once(request, "response"));
  return { status: response.statusCode, headers: response.headers, text: await text(response) };
}

test("decodes each segment of a path by itself", async () => {
  const answers = {
    "/one/plain?a/b": "plain",
    "/one/a%2Fb": "a/b",
    "/one/caf%C3%A9%20%F0%9F%A9%B8": "café 🩸",
    "/one/1+1%3D2": "1+1=2",
    "/one/100%": "100%",
    "/one/%FF%zz": "\ufffd%zz",
    "/one/..%2F..%2Fsecret": "../../secret",
    "/rest/a/b%2Fc//d/": "a/b/c//d/",
    "/caf%C3%A9%20au%20lait": "plain text",
  };
  for (const [path, answer] of Object.entries(answers)) {
    const { status, text } = await get(path);
    assert.deepEqual([path, status, text], [path, 200, answer]);
  }
});

test("takes a path for nothing but what it says", async () => {
  const lookalikes = [
    "//secret",
    "/secret/",
    "/Secret",
    "/%2Fsecret",
    "/one//secret",
    "/rest%2F..%2Fsecret",
  ];
  for (const path of [...lookalikes, "/one/", "/one/a/b", "/rest/", "/rest"]) {
    const { status, text } = await get(path);
    assert.deepEqual([path, status, text], [path, 404, "not found\n"]);
  }
  // These are `/secret` in other words. Here workerd resolves them, and on Cloudflare `FetchEvent.head` does.
  for (const path of ["/one/../secret", "/one/%2e%2E/secret", "/one\\..\\secret"]) {
    assert.equal((await get(path)).text, "secret");
  }
});

test("goes by the method, and says which ones there are", async () => {
  assert.equal((await get("/one/1", { method: "POST" })).text, "posted");
  assert.equal((await get("/one/1", { method: "PURGE" })).text, "purged");
  for (const method of ["PUT", "OPTIONS"]) {
    const { status, headers, text } = await get("/one/1", { method });
    assert.deepEqual(
      [status, headers.allow, text],
      [405, "GET, HEAD, POST, PURGE", "method not allowed\n"],
    );
  }
});

test("answers HEAD like GET, without the body", async () => {
  for (const path of ["/one/1", "/lines", "/nothing"]) {
    const [head, whole] = [await get(path, { method: "HEAD" }), await get(path)];
    assert.deepEqual([head.status, head.text], [whole.status, ""]);
    assert.equal(head.headers["content-type"], whole.headers["content-type"]);
    assert.notEqual(whole.text, "");
  }
  // A handler that writes a body for nobody still gets to its end.
  await eventually(() => assert.ok(server.getLogs().some((log) => log.message === "HEAD is done")));
});

test("leaves a group of routes to a router of its own", async () => {
  const headers = { authorization: "ada" };
  assert.equal((await get("/admin")).status, 401);
  assert.equal((await get("/admin/nothing")).status, 401);
  assert.equal((await get("/admin", { headers })).text, "overview");
  assert.equal((await get("/admin/users/7", { method: "DELETE", headers })).text, "user 7 is gone");
  assert.equal((await get("/admin/users/7", { headers })).headers.allow, "DELETE");
  assert.equal((await get("/admin/nothing", { headers })).status, 404);
});

test("keeps any text in a cookie, and nothing but the cookie in its header", async () => {
  const value = '1; Domain=evil.example\r\nX-Evil: 1, "é 🩸" 100% = \0';
  const response = await server.fetch("/cookies", { method: "POST", body: value });
  const [first, second, ...others] = response.headers.getSetCookie();
  assert.match(first, /^first=[\w%.-]+; Path=\/; SameSite=Lax; Secure; HttpOnly$/);
  assert.equal(second, "second=2; Path=/; SameSite=Lax; Secure");
  assert.deepEqual([others, response.headers.has("x-evil")], [[], false]);

  const [pair] = first.split(";");
  assert.equal(decodeURIComponent(pair.slice("first=".length)), value);
  const { text } = await get("/cookies", { headers: { cookie: `${pair}; second=2` } });
  assert.equal(text, `[(first, ${value}), (second, 2)]`);
  assert.equal((await get("/cookies")).text, "[]");
});

test("stops at a mistake in the program, and says where", async () => {
  const mistakes = {
    "/wrong-name/a": "requires_violation in workers.Router.Path.get",
    "/wrong-star/a": "assertion_failed in workers.Router.match_path",
    "/wrong-braces": "assertion_failed in workers.Router.match_path",
    "/wrong-cookie": "requires_violation in workers.Response.with_cookie",
  };
  for (const [path, mistake] of Object.entries(mistakes)) {
    const { stack } = await server
      .getWorker()
      .fetch(path)
      .catch((error) => error);
    assert.ok(stack.startsWith(`BloodTrap: ${mistake}\n`), stack);
    // In an optimized program, the handler can be a part of `main`.
    assert.match(stack, /\n +at (main|routing_fixture\.handle) /);
  }
});
