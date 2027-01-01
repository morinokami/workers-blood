import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { eventually, startWorker } from "./harness.js";

const worker = await startWorker("test/fixtures/cache", "../listener/wrangler.jsonc");

/**
 * @param {string} path
 * @param {any} [init]
 */
async function get(path, init) {
  const response = await worker.fetch(path, init);
  return { status: response.status, headers: response.headers, text: await response.text() };
}

/**
 * Has the Worker store `body` for its own URL.
 * @param {string} path
 * @param {string} body
 * @param {Record<string, string>} headers of the stored response
 * @param {string} [cache]
 */
async function put(path, body, headers, cache = "") {
  const stored = Object.entries(headers).map(([name, value]) => [`store-${name}`, value]);
  const { status } = await get(path, {
    method: "PUT",
    body,
    headers: { cache, ...Object.fromEntries(stored) },
  });
  assert.equal(status, 204);
}

const MINUTE = { "cache-control": "max-age=60" };
const LINES = "line 0\nline 1\nline 2\nline 3\nline 4\n";

/**
 * The page that the cache has, or gets soon. When it has none, the Worker fails instead of making one.
 * @param {string} path
 */
const found = (path) =>
  eventually(async () => {
    const response = await get(path, { headers: { say: "fail" } });
    assert.equal(response.status, 200);
    return response;
  });

test("keeps a response for a URL until it is deleted", async () => {
  const url = "/stored/a?b=1";
  assert.equal((await get(url)).status, 404);
  await put(url, "héllo 🩸", { ...MINUTE, "x-own": "yes" });
  const { status, headers, text } = await get(url);
  assert.deepEqual([status, headers.get("x-own"), text], [200, "yes", "héllo 🩸"]);
  assert.equal((await get("/stored/a?b=2")).status, 404);
  assert.equal((await get(url, { method: "POST" })).status, 404);

  assert.equal((await get(url, { method: "DELETE" })).text, "true");
  assert.equal((await get(url, { method: "DELETE" })).text, "false");
  assert.equal((await get(url)).status, 404);
});

test("has stored what the client sends before the client gets its answer", async () => {
  for (const body of ["short", "long ".repeat(200_000)]) {
    const headers = { "store-cache-control": "max-age=60", later: "yes" };
    assert.equal((await get("/stored/sent", { method: "PUT", body, headers })).status, 204);
    assert.equal((await get("/stored/sent")).text, body);
  }

  // The program goes on when the cache doesn't take it, and the log says why.
  worker.clearLogs();
  const headers = { "store-vary": "*", later: "yes" };
  const { status } = await get("/stored/refused", { method: "PUT", body: "refused", headers });
  assert.equal(status, 204);
  const errors = worker.getLogs().filter(({ level }) => level === "error");
  assert.match(errors.map(({ message }) => message).join(), /^TypeError: Cannot cache response/);
});

test("keeps caches with a name apart", async () => {
  const url = "/stored/named";
  await put(url, "in pages", MINUTE, "pages");
  assert.equal((await get(url)).status, 404);
  assert.equal((await get(url, { headers: { cache: "others" } })).status, 404);
  assert.equal((await get(url, { method: "DELETE" })).text, "false");
  assert.equal((await get(url, { headers: { cache: "pages" } })).text, "in pages");
});

test("answers ranges and conditions", async () => {
  const url = "/stored/letters";
  const [before, changed, after] = [1, 2, 3].map((day) =>
    new Date(Date.UTC(2026, 0, day)).toUTCString(),
  );
  await put(url, "abcde", { ...MINUTE, etag: '"v1"', "last-modified": changed });
  const part = await get(url, { headers: { range: "bytes=1-2" } });
  assert.deepEqual(
    [part.status, part.text, part.headers.get("content-range")],
    [206, "bc", "bytes 1-2/5"],
  );
  for (const [name, current, old] of [
    ["if-none-match", '"v1"', '"v0"'],
    ["if-modified-since", after, before],
  ]) {
    const same = await get(url, { headers: { [name]: current } });
    assert.deepEqual([same.status, same.text], [304, ""]);
    assert.equal((await get(url, { headers: { [name]: old } })).text, "abcde");
  }
});

test("doesn't keep what the headers don't allow", async () => {
  const cookie = { ...MINUTE, "set-cookie": "a=1" };
  for (const headers of [
    { "cache-control": "no-store" },
    { "cache-control": "private, max-age=60" },
    cookie,
    {},
  ]) {
    await put("/stored/not", "a secret", /** @type {any} */ (headers));
    assert.equal((await get("/stored/not")).status, 404, JSON.stringify(headers));
  }
});

test("says why a response can't be stored", async () => {
  assert.deepEqual(JSON.parse((await get("/complaints")).text), [
    "TypeError: Cannot cache response to non-GET request.",
    "TypeError: Cannot cache response to a range request (206 Partial Content).",
    "TypeError: Cannot cache response with 'Vary: *' header.",
    "the body went out already: `body.tee()` makes two of one",
    "TypeError: Invalid URL: /refused",
  ]);
});

test("makes a page once, and then takes it from the cache", async () => {
  const made = await get("/page/once", { headers: { say: "hello" } });
  for (const { status, headers, text } of [made, await found("/page/once")]) {
    assert.deepEqual([status, text], [200, "hello"]);
    assert.equal(headers.get("content-type"), "text/plain;charset=UTF-8");
    // The Worker adds this one to what `respond` returns.
    assert.equal(headers.get("x-frame-options"), "DENY");
  }
});

test("stores a page while the client gets it", async () => {
  const response = await worker.fetch("/page/lines", { headers: { say: "lines" } });
  const started = performance.now();
  /** @type {[string, number][]} */
  const pieces = [];
  const decoder = new TextDecoder();
  for await (const piece of /** @type {any} */ (response.body)) {
    pieces.push([decoder.decode(piece), performance.now() - started]);
  }
  assert.equal(pieces.map(([text]) => text).join(""), LINES);
  assert.ok(
    pieces.length > 1 && pieces[1][1] < 300,
    `the second of ${pieces.length} pieces took ${pieces[1]?.[1]} ms`,
  );
  assert.equal((await found("/page/lines")).text, LINES);
});

test("stores the whole page when the client leaves in the middle", async () => {
  const client = new AbortController();
  const response = await worker.fetch("/page/left", {
    headers: { say: "lines" },
    signal: client.signal,
  });
  await response.body?.getReader().read();
  client.abort();
  assert.equal((await found("/page/left")).text, LINES);
});

test("doesn't store a failure, a part, or the answer to anything but a GET", async () => {
  worker.clearLogs();
  /** @type {[number, any][]} */
  const answers = [
    [404, { headers: { say: "fail" } }],
    [206, { headers: { say: "part" } }],
    [304, { headers: { say: "not modified" } }],
    [200, { method: "HEAD" }],
    [200, { method: "POST" }],
    [404, { headers: { say: "fail" } }],
  ];
  for (const [status, init] of answers) assert.equal((await get("/page/not", init)).status, status);
  // JavaScript complains when somebody tries.
  assert.deepEqual(
    worker.getLogs().filter(({ level }) => level !== "info"),
    [],
  );

  await get("/page/not", { headers: { say: "stored" } });
  assert.equal((await found("/page/not")).text, "stored");
  assert.equal(
    (await get("/page/not", { method: "POST", headers: { say: "posted" } })).text,
    "posted",
  );
});

test("answers all the same when a page can't be stored, and logs why", async () => {
  worker.clearLogs();
  for (const say of ["vary", "stream"])
    assert.equal((await get("/page/sad", { headers: { say } })).text, say);
  await eventually(() => {
    const errors = worker
      .getLogs()
      .flatMap(({ level, message }) => (level === "error" ? [message] : []));
    assert.equal(errors.length, 2);
    assert.match(errors.join(), /TypeError: Cannot cache response with 'Vary: \*' header/);
    assert.match(errors.join(), /the body went out already/);
  });
});

test("can be done by hand", async () => {
  assert.equal((await get("/by-hand", { headers: { say: "lines" } })).text, LINES);
  assert.equal((await found("/by-hand")).text, LINES);
});
