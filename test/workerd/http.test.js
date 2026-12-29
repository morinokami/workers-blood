import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { setTimeout } from "node:timers/promises";
import { eventually, startWorker } from "./harness.js";

const worker = await startWorker("test/fixtures/http");

/**
 * @param {string} path
 * @param {RequestInit & { duplex?: "half" }} [init]
 */
async function get(path, init) {
  const response = await worker.fetch(path, /** @type {any} */ (init));
  return { status: response.status, headers: response.headers, text: await response.text() };
}

/** @param {any} body */
const post = (body) => ({ method: "POST", body });

/**
 * What the Worker's own client says about a request to the same Worker.
 * @param {string} kind
 * @param {string} path
 */
const ask = async (kind, path) => (await get(`/client/${kind}?http://self${path}`)).text;

/**
 * Reads a body that breaks off, and returns what came before that.
 * @param {string} path
 */
async function readBroken(path) {
  const { body } = await worker.fetch(path);
  const decoder = new TextDecoder();
  let text = "";
  await assert.rejects(async () => {
    for await (const chunk of /** @type {any} */ (body)) text += decoder.decode(chunk);
  });
  return text;
}

/**
 * What the exchanges logged about the end of their responses since the last call, once there are `count` lines.
 * With 0, it forgets what earlier requests left behind.
 * @param {number} count
 */
async function endings(count) {
  await setTimeout(20);
  const lines = await eventually(() => {
    const lines = worker
      .getLogs()
      .flatMap(({ message }) => (message.startsWith("closed") ? [message] : []));
    assert.ok(lines.length >= count, `only this ended: ${lines.join(", ")}`);
    return lines;
  });
  worker.clearLogs();
  return lines;
}

test("answers with the status, the headers and the body of a reply", async () => {
  const hello = await get("/reply/hello");
  assert.deepEqual([hello.status, hello.text, hello.headers.get("x-seen")], [200, "hello", "yes"]);
  assert.deepEqual((await get("/reply/cookies")).headers.getSetCookie(), ["a=1; Path=/, x", "b=2"]);
  assert.equal((await get("/reply/framing")).text, "three");
  const moved = await get("/reply/redirect", { redirect: "manual" });
  assert.deepEqual([moved.status, moved.headers.get("location")], [302, "/echo"]);
  for (const [path, status] of /** @type {const} */ ([
    ["no-content", 204],
    ["same", 304],
  ])) {
    const empty = await get(`/reply/${path}`);
    assert.deepEqual([empty.status, empty.text], [status, ""]);
  }
});

test("answers HEAD as GET, without the body", async () => {
  // Wrangler compresses a response for a client that accepts it, and drops the length.
  const init = { method: "HEAD", headers: { "accept-encoding": "identity" } };
  const { status, headers, text } = await get("/reply/hello", init);
  assert.deepEqual([status, headers.get("content-length"), text], [200, "5", ""]);
  const stream = await get("/pull/forever", init);
  assert.deepEqual(
    [stream.headers.get("content-type"), stream.text],
    ["text/event-stream; charset=utf-8", ""],
  );
});

test("hands over the method, the query, the headers and the body", async () => {
  const { host } = (await worker.listen()).url;
  assert.equal((await get("/echo?a=1&b=%20")).text, `GET a=1&b=%20 [${host}, -, -] `);
  const headers = { "content-type": "text/css", cookie: "a=1" };
  assert.equal(
    (await get("/echo", { ...post("ö{}"), headers })).text,
    `POST  [${host}, text/css, a=1] ö{}`,
  );
});

test("refuses what has no route", async () => {
  assert.equal((await get("/nowhere")).status, 404);
  assert.equal((await get("/reply/a%2Fb")).status, 400);
  assert.equal((await get("/echo", { method: "PURGE" })).status, 501);
  const wrong = await get("/echo", { method: "DELETE" });
  assert.deepEqual([wrong.status, wrong.headers.get("allow")], [405, "GET, HEAD, POST"]);
});

test("limits the size of bodies, whether their length is known or not", async () => {
  for (const [path, max] of /** @type {const} */ ([
    ["/small", 8],
    ["/large", 5_000_000],
    ["/echo", 1_048_576],
  ])) {
    for (const [size, status] of [
      [max, 200],
      [max + 1, 413],
    ]) {
      const body = new Uint8Array(size);
      assert.equal((await get(path, post(body))).status, status, `${size} bytes for ${path}`);
      const stream = { ...post(new Blob([body]).stream()), duplex: /** @type {const} */ ("half") };
      assert.equal(
        (await get(path, stream)).status,
        status,
        `a stream of ${size} bytes for ${path}`,
      );
    }
  }
});

test("asks check_head before it takes the body", async () => {
  const { status, text } = await get("/echo", {
    ...post(new Uint8Array(2_000_000)),
    headers: { "x-stop": "now" },
  });
  assert.deepEqual([status, text], [403, "stopped"]);
});

test("sends a stream as it is pulled", async () => {
  await endings(0);
  const { body } = await worker.fetch("/pull/pieces");
  const decoder = new TextDecoder();
  /** @type {[string, number][]} */
  const pieces = [];
  for await (const chunk of /** @type {any} */ (body))
    pieces.push([decoder.decode(chunk), performance.now()]);
  assert.equal(pieces.map(([text]) => text).join(""), "1 2 3 4 5 ");
  assert.ok(
    pieces[pieces.length - 1][1] - pieces[0][1] > 150,
    "the first piece came long before the last one",
  );
  assert.deepEqual(await endings(1), ["closed 1 StreamCloseReason.Closed"]);
});

test("asks again after a while when there is nothing to pull", async () => {
  const started = performance.now();
  assert.equal((await get("/pull/wait")).text, "3 6 9 ");
  // Six times there is nothing, and what there is takes 60 ms each time.
  assert.ok(performance.now() - started > 6 * 50 + 3 * 60 - 10);
  assert.deepEqual(await endings(1), ["closed 1 StreamCloseReason.Closed"]);
});

test("breaks a stream off when the exchange aborts it or traps", async () => {
  assert.equal(await readBroken("/pull/abort"), "1 ");
  assert.deepEqual(await endings(1), ["closed 1 StreamCloseReason.IoError"]);
  // After a trap no more Blood runs, but only for that request.
  assert.equal(await readBroken("/pull/trap"), "1 ");
  assert.equal((await get("/reply/hello")).status, 200);
  assert.deepEqual(await endings(1), ["closed 0 StreamCloseReason.Closed"]);
});

test("notices that the client left", async () => {
  const { body } = await worker.fetch("/pull/forever");
  const reader = /** @type {any} */ (body).getReader();
  await reader.read();
  await reader.cancel();
  assert.deepEqual(await endings(1), ["closed 1 StreamCloseReason.PeerClosed"]);
  // Before the response starts, the event ends where it waits, and nobody tells the exchange.
  await ask("impatient", "/reply/slow");
  await setTimeout(1000);
  assert.deepEqual(await endings(1), ["closed 4 StreamCloseReason.Closed"]);
});

test("fails where a Worker can't do what the exchange asks for", async () => {
  for (const [path, message] of /** @type {const} */ ([
    ["/outcome/sse", /return `Pull` with `http.ResponseHead.sse\(\)`/],
    ["/outcome/upgrade", /a Worker can't hand its connection over/],
    ["/outcome/abort", /the exchange aborted the request/],
    ["/reply/bad-status", /Response.*status/],
    ["/pull/bad-status", /Response.*status/],
  ])) {
    await assert.rejects(worker.getWorker().fetch(path), message);
  }
});

test("pipes a response through the exchange", async () => {
  const hello = await get("/pipe?http://self/reply/hello");
  assert.deepEqual([hello.status, hello.text, hello.headers.get("x-seen")], [200, "HELLO", "yes"]);
  assert.equal((await get("/pipe?http://self/reply/gzip")).text, "COMPRESSED");
  assert.equal((await get("/pipe?http://self/reply/no-content")).status, 204);
  assert.equal((await get("/pipe?http://self/reply/slow")).status, 504);
  assert.equal((await get("/pipe?nonsense")).status, 502);
});

test("ends both sides of a pipe when one does", async () => {
  await endings(0);
  assert.equal(await readBroken("/pipe?http://self/pull/abort"), "1 ");
  const broken = ["closed 1 StreamCloseReason.IoError", "closed 2 StreamCloseReason.IoError"];
  assert.deepEqual(await endings(2), broken);
  const { body } = await worker.fetch("/pipe?http://self/pull/forever");
  const reader = /** @type {any} */ (body).getReader();
  await reader.read();
  await reader.cancel();
  const left = ["closed 2 StreamCloseReason.PeerClosed", "closed 1 StreamCloseReason.PeerClosed"];
  assert.deepEqual(await endings(2), left);
});

test("sends the requests of http.Client", async () => {
  assert.equal(await ask("get", "/echo?a=1"), "200 [-, -] GET a=1 [self, -, -] ");
  assert.equal(await ask("post", "/echo"), "200 [-, -] POST  [self, application/json, -] {}");
  assert.equal(await ask("get", "/reply/redirect"), "302 [-, /echo] Found\n");
  assert.equal(await ask("get", "/reply/gzip"), "200 [-, -] compressed");
  assert.equal(await ask("get", "/reply/br"), "200 [-, -] compressed");
  assert.match(await ask("get", "/reply/deflate"), /^200 \[deflate, -\] x/);
});

test("works with the layers that http has for clients", async () => {
  assert.equal(await ask("browse", "/reply/redirect"), "200 [-, -] GET  [self, -, seen=1] ");
  assert.equal(await ask("browse", "/reply/deflate"), "200 [-, -] hi");
  await endings(0);
  assert.equal(await ask("browse", "/reply/busy"), "503 [-, -] busy");
  const tries = Array(3).fill("closed 0 StreamCloseReason.Closed");
  assert.deepEqual(await endings(4), [...tries, "closed 4 StreamCloseReason.Closed"]);
});

test("reads the body of a response in pieces, and cancels what is left of it", async () => {
  assert.equal(await ask("pieces", "/reply/hello"), "[hel, lo, ]");
  await endings(0);
  assert.equal(await ask("beginning", "/pull/forever"), "1 false");
  const lines = ["closed 1 StreamCloseReason.PeerClosed", "closed 4 StreamCloseReason.Closed"];
  assert.deepEqual(await endings(2), lines);
});

test("tells http.Client why there is no response", async () => {
  const slow = "timed out during total";
  assert.equal(await ask("impatient", "/reply/slow"), `GET http://self/reply/slow: ${slow}`);
  assert.equal(await ask("impatient", "/pull/forever"), `GET http://self/pull/forever: ${slow}`);
  assert.equal(
    await ask("limited", "/reply/hello"),
    "GET http://self/reply/hello: HTTP 200: body of 5 bytes over 4",
  );
  assert.match(await ask("pieces", "/pull/abort"), /^GET http:\/\/self\/pull\/abort: body read: ./);
  const { text } = await get("/client/get?nonsense");
  assert.equal(text, "GET nonsense: invalid url: Invalid URL: nonsense");
});

test("sends a batch of requests a few at a time, and keeps their order", async () => {
  const slow = "http://self/reply/slow";
  const urls = [
    slow,
    "http://self/echo?1",
    "nonsense",
    "http://self/reply/gzip",
    "http://self/echo?2",
  ];
  assert.deepEqual((await get(`/client/all?${urls.join(",")}`)).text.split("\n"), [
    `GET ${slow}: timed out during total`,
    "200 [-, -] GET 1 [self, -, -] ",
    "GET nonsense: invalid url: Invalid URL: nonsense",
    "200 [-, -] compressed",
    "200 [-, -] GET 2 [self, -, -] ",
    "",
  ]);
  // Each of these gives up after 1200 ms, and three of them do so at the same time.
  const started = performance.now();
  await get(`/client/all?${Array(4).fill(slow).join(",")}`);
  const took = performance.now() - started;
  assert.ok(took > 2300 && took < 3500, `took ${took} ms`);
});

test("serves and calls an API in a Durable Object", async () => {
  assert.equal(
    (await get("/client/shelf")).text,
    "[Book { id: 1, title: Dracula }] Book { id: 1, title: Dracula } Book { id: 2, title: Carmilla } " +
      "Result.Err { error: GET http://shelf/books/9: HTTP 404 Not Found }",
  );
});
