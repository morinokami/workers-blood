import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { afterEach, test, vi } from "vite-plus/test";
import { fetching } from "../../src/runtime/bindings/fetch.js";
import { Event } from "../../src/runtime/event.js";
import { fetch, FetchEvent, makeResponse } from "../../src/runtime/events/fetch.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test("has a time limit that ends with the event", async () => {
  vi.useFakeTimers();
  /** @type {AbortSignal[]} */
  const signals = [];
  const fetcher = /** @type {any} */ ({
    async fetch(/** @type {Request} */ request) {
      signals.push(request.signal);
      return new Response();
    },
  });
  /** @type {[boolean, string, string, string[], null]} */
  const request = [false, "GET", "https://example.com/", [], null];
  const event = new Event("fetch", { owner: "", env: {}, ctx: {} });
  await fetching.send(event, fetcher, 100, undefined, undefined, ...request);
  vi.advanceTimersByTime(99);
  await fetching.sendAll(event, fetcher, 100, undefined, undefined, request, request);
  vi.advanceTimersByTime(1);
  assert.deepEqual(
    signals.map(({ aborted }) => aborted),
    [true, false, false],
  );
  assert.equal(signals[0].reason.name, "TimeoutError");
  // A timer would keep a Durable Object from sleeping.
  event.end();
  vi.advanceTimersByTime(1000);
  assert.deepEqual(
    signals.map(({ aborted }) => aborted),
    [true, false, false],
  );
});

test("stops the clock while a response waits for the program", async () => {
  vi.useFakeTimers();
  /** @type {AbortSignal[]} */
  const signals = [];
  const fetcher = /** @type {any} */ ({
    fetch(/** @type {Request} */ { url, signal }) {
      signals.push(signal);
      if (url.endsWith("quick")) return Promise.resolve(new Response("here"));
      return new Promise((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason)),
      );
    },
  });
  const event = new Event("fetch", { owner: "", env: {}, ctx: {} });
  const start = (/** @type {string} */ path) =>
    fetching.start(
      event,
      fetcher,
      100,
      undefined,
      undefined,
      false,
      "GET",
      `https://example.com/${path}`,
      [],
      null,
    );
  const aborted = () => signals.map((signal) => signal.aborted);

  const [quick, slow, left] = [start("quick"), start("slow"), start("quick")];
  const late = assert.rejects(slow, { name: "TimeoutError" });
  await Promise.all([quick, left]);
  await vi.advanceTimersByTimeAsync(1000);
  await late;
  assert.deepEqual(aborted(), [false, true, false]);

  const [status] = fetching.handOver(await quick);
  assert.equal(status, 200);
  vi.advanceTimersByTime(99);
  assert.deepEqual(aborted(), [false, true, false]);
  vi.advanceTimersByTime(1);
  assert.deepEqual(aborted(), [true, true, false]);
  assert.equal(signals[0].reason.name, "TimeoutError");

  // Nobody can read the body of the last one any more.
  event.end();
  assert.deepEqual(aborted(), [true, true, true]);
  assert.equal(vi.getTimerCount(), 0);
});

test("gives up what still waits for an answer when the event is over", async () => {
  vi.useFakeTimers();
  /** @type {Map<string, AbortSignal>} */
  const signals = new Map();
  const fetcher = /** @type {any} */ ({
    fetch(/** @type {Request} */ { url, signal }) {
      signals.set(new URL(url).pathname, signal);
      if (url.endsWith("quick")) return Promise.resolve(new Response("here"));
      if (url.endsWith("broken")) return Promise.reject(new Error("there is no such server"));
      return new Promise((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason)),
      );
    },
  });
  /** @type {(path: string) => [boolean, string, string, string[], null]} */
  const get = (path) => [false, "GET", `https://example.com/${path}`, [], null];
  const event = new Event("fetch", { owner: "", env: {}, ctx: {} });
  await fetching.send(event, fetcher, undefined, undefined, undefined, ...get("quick"));
  await assert.rejects(
    fetching.send(event, fetcher, 100, undefined, undefined, ...get("broken")),
    /no such server/,
  );
  await fetching.sendAll(event, fetcher, 100, undefined, undefined, get("both/broken"));
  const slow = fetching.send(event, fetcher, undefined, undefined, undefined, ...get("slow"));
  const both = fetching.sendAll(
    event,
    fetcher,
    100,
    undefined,
    undefined,
    get("both/quick"),
    get("both/slow"),
  );
  event.end();
  await assert.rejects(slow, { name: "AbortError" });
  assert.equal((await both).at(0), true);
  // Nothing is left that would keep a Durable Object awake. The answer that was there can be on its way to a client, and
  // what has failed before is forgotten.
  const aborted = [...signals].filter(([, signal]) => signal.aborted).map(([path]) => path);
  assert.deepEqual(aborted, ["/slow", "/both/quick", "/both/slow"]);
  vi.advanceTimersByTime(1000);
  assert.equal(signals.get("/both/quick")?.reason.name, "AbortError");
  assert.equal(signals.get("/quick")?.aborted, false);
});

test("has no time limit for a WebSocket that is open", async () => {
  vi.useFakeTimers();
  /** @type {AbortSignal[]} */
  const signals = [];
  const fetcher = /** @type {any} */ ({
    async fetch(/** @type {Request} */ request) {
      signals.push(request.signal);
      return Object.assign(new Response(), { webSocket: new EventTarget() });
    },
  });
  /** @type {[boolean, string, string, string[], null]} */
  const request = [false, "GET", "https://example.com/", [], null];
  const event = new Event("fetch", { owner: "", env: {}, ctx: {} });
  await fetching.send(event, fetcher, 100, undefined, undefined, ...request);
  await fetching.sendAll(event, fetcher, 100, undefined, undefined, request);
  vi.advanceTimersByTime(1000);
  assert.deepEqual(
    signals.map(({ aborted }) => aborted),
    [false, false],
  );
});

test("lets go of a response that Cloudflare drops", async () => {
  for (const isGone of [true, false]) {
    const client = new AbortController();
    const request = new Request("https://example.com/", { signal: client.signal });
    const event = new FetchEvent({ owner: "", env: {}, ctx: { storage: {} } }, request);
    if (isGone) client.abort();
    let isWanted = true;
    event.answer(200, [], new ReadableStream({ cancel: () => void (isWanted = false) }));
    assert.equal(isWanted, !isGone);
    // Cloudflare sends no response of a Durable Object before the storage has all that was written.
    client.abort();
    assert.equal(isWanted, false);
  }
});

test("listens for a client that leaves only when somebody waits for the end of the body", async () => {
  const bytes = new TextEncoder().encode("tea");
  for (const [body, count] of /** @type {const} */ ([
    [null, 0],
    [bytes, 0],
    [new Response("tea"), 1],
    [new Response("tea").body, 1],
  ])) {
    const { signal } = new AbortController();
    const event = new FetchEvent(
      { owner: "", env: {}, ctx: {} },
      new Request("https://example.com/", { signal }),
    );
    event.respond(200, [], body);
    assert.equal(getEventListeners(event.request.signal, "abort").length, count);
    assert.equal(await (await event.response).text(), body ? "tea" : "");
    event.end();
  }
});

test("breaks a body off at the end of the event, unless it is complete", async () => {
  vi.stubGlobal("IdentityTransformStream", TransformStream);
  for (const isComplete of [true, false]) {
    const request = new Request("https://example.com/");
    const event = new FetchEvent({ owner: "", env: {}, ctx: {} }, request);
    const writer = event.stream(200, []);
    const abort = vi.spyOn(writer, "abort");
    const text = (await event.response).text();
    await writer.write(new TextEncoder().encode("tea"));
    if (isComplete) {
      await writer.close();
      assert.equal(await text, "tea");
    }
    event.end();
    if (!isComplete) await assert.rejects(text, /the handler ended before the response did/);
    // It would do nothing to a complete one, but the error for it takes time to make.
    assert.equal(abort.mock.calls.length, isComplete ? 0 : 1);
  }
});

test("stores the body of a request as it came", () => {
  const request = new Request("https://example.com/", { method: "PUT", body: "tea" });
  const event = new FetchEvent({ owner: "", env: {}, ctx: {} }, request);
  // Anything in between would lose the length, without which Cloudflare's cache answers no request for a part of it.
  assert.equal(makeResponse(200, [], event).body, request.body);
});

test("resolves the path, which Cloudflare leaves as the client wrote it", () => {
  const paths = {
    "/one/../secret": "/secret",
    "/one/%2e%2E/secret": "/secret",
    "/one\\..\\secret": "/secret",
    "/./secret?from=/a/../b": "/secret?from=/a/../b",
    "/one/..%2Fsecret": "/one/..%2Fsecret",
    "//secret/": "//secret/",
  };
  for (const [path, resolved] of Object.entries(paths)) {
    // Node's `Request` would resolve the path by itself, so this only looks like one.
    const request = { method: "GET", url: `https://example.com${path}`, headers: new Headers() };
    const event = new FetchEvent({ owner: "", env: {}, ctx: {} }, /** @type {any} */ (request));
    assert.equal(event.head(), `GET\nhttps://example.com${resolved}\n\n`);
  }
});

test("says where in the world a Durable Object should be", async () => {
  /** @type {unknown[][]} */
  const asked = [];
  const namespace = /** @type {any} */ ({
    idFromName: (/** @type {string} */ name) => `the ID of ${name}`,
    get(/** @type {unknown[]} */ ...args) {
      asked.push(args);
      return { fetch: async () => new Response("hello") };
    },
  });
  const event = new Event("fetch", { owner: "", env: {}, ctx: {} });
  const room = /** @type {const} */ ([namespace, "name", "room", "weur"]);
  await fetching.send(
    event,
    [...room],
    undefined,
    undefined,
    undefined,
    false,
    "GET",
    "https://example.com/",
    [],
    null,
  );
  assert.deepEqual(asked, [["the ID of room", { locationHint: "weur" }]]);
});

test("leaves no time limit behind when the ID of a Durable Object is wrong", async () => {
  vi.useFakeTimers();
  const namespace = /** @type {any} */ ({
    idFromString() {
      throw new TypeError("Invalid Durable Object ID: must be 64 hex digits");
    },
  });
  /** @type {[boolean, string, string, string[], null]} */
  const request = [false, "GET", "https://example.com/", [], null];
  const event = new Event("fetch", { owner: "", env: {}, ctx: {} });
  for (const answer of [
    fetching.send(event, [namespace, "id", "1", undefined], 100, undefined, undefined, ...request),
    fetching.sendAll(event, [namespace, "id", "1", undefined], 100, undefined, undefined, request),
  ])
    await assert.rejects(answer, /must be 64 hex digits/);
  assert.equal(vi.getTimerCount(), 0);
});

test("takes no redirect for an answer when there must not be one, and lets go of its body", async () => {
  const event = new Event("fetch", { owner: "", env: {}, ctx: {} });
  /** @type {number[]} */
  const cancelled = [];
  const statuses = [301, 302, 303, 307, 308];
  for (const status of statuses) {
    const body = new ReadableStream({ cancel: () => void cancelled.push(status) });
    const response = new Response(body, { status, headers: { location: "/elsewhere" } });
    const fetcher = /** @type {any} */ ({ fetch: async () => response });
    const answer = fetching.send(
      event,
      fetcher,
      undefined,
      undefined,
      "error",
      false,
      "GET",
      "https://example.com/",
      [],
      null,
    );
    await assert.rejects(answer, /the answer is a redirect to \/elsewhere/, `${status}`);
  }
  assert.deepEqual(cancelled, statuses);
});

test("warns once when it can't learn that a client has left", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const pool = /** @type {any} */ ({ run: async () => {} });
  /** @param {boolean | undefined} flag @param {object} [ctx] */
  const answer = async (flag, ctx = {}) => {
    vi.stubGlobal("Cloudflare", { compatibilityFlags: { enable_request_signal: flag } });
    const scope = { owner: "", env: {}, ctx };
    await assert.rejects(
      async () => fetch(pool, scope, new Request("https://example.com/")),
      /without answering/,
    );
    return warn.mock.calls.length;
  };
  assert.equal(await answer(true), 0);
  assert.equal(await answer(undefined), 0);
  // What a Durable Object has begun goes on in any case.
  assert.equal(await answer(false, { storage: {} }), 0);
  assert.equal(await answer(false), 1);
  assert.equal(await answer(false), 1);
  assert.match(String(warn.mock.calls[0][0]), /Set it to 2026-12-01 or later/);
});
