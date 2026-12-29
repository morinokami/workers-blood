import assert from "node:assert/strict";
import { setTimeout } from "node:timers/promises";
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
      return Object.assign(new Response(), { webSocket: {} });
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

/**
 * Sends requests to servers on Cloudflare's network. Eight responses can be open there, and the next one comes when the
 * body of one of them has ended, which it only does when somebody reads it. Returns the bodies that Blood gets.
 * @param {number} count
 * @param {(i: number) => Iterator<unknown> | AsyncIterator<unknown> | Promise<void> | void} partsOf the parts of a body,
 *   or nothing for a response without one, which can take its time
 * @returns {Promise<any[]>}
 */
async function sendAll(count, partsOf) {
  let open = 0;
  /** @type {(() => void)[]} */
  const waiting = [];
  const close = () => {
    open -= 1;
    for (const goOn of waiting.splice(0)) goOn();
  };
  const fetcher = /** @type {any} */ ({
    async fetch(/** @type {Request} */ { url }) {
      while (open === 8) await /** @type {Promise<void>} */ (new Promise((r) => waiting.push(r)));
      open += 1;
      const parts = await partsOf(Number(new URL(url).pathname.slice(1)));
      if (!parts) {
        close();
        return new Response(null, { status: 204 });
      }
      const pull = async (/** @type {ReadableStreamDefaultController} */ controller) => {
        try {
          const { done, value } = await parts.next();
          if (!done) return controller.enqueue(new TextEncoder().encode(String(value)));
          controller.close();
        } catch (error) {
          controller.error(error);
        }
        close();
      };
      return new Response(new ReadableStream({ pull }, { highWaterMark: 0 }));
    },
  });
  const event = new Event("fetch", { owner: "", env: {}, ctx: {} });
  /** @type {[boolean, string, string, string[], null][]} */
  const requests = [];
  for (let i = 0; i < count; i++)
    requests.push([false, "GET", `https://example.com/${i}`, [], null]);
  const sent = await fetching.sendAll(event, fetcher, undefined, undefined, undefined, ...requests);
  // Four for each: `true`, the status, how many headers there are, which is none, and the body.
  assert.equal(sent.length, 4 * count);
  return sent.filter((_, i) => i % 4 === 3);
}

/** @param {any} body */
const textOf = (body) => (body instanceof ReadableStream ? new Response(body) : body).text();

test(
  "reads bodies ahead, because other responses don't come before that",
  { timeout: 5000 },
  async () => {
    const bodies = await sendAll(30, (i) => {
      if (i === 8) return;
      return (async function* () {
        yield `${i} is `;
        // Up to seven that never end leave room for the others.
        if (i < 7) await new Promise(() => {});
        if (i === 7) throw new Error("it broke off");
        yield "whole";
      })();
    });
    for (const [i, body] of bodies.slice(0, 7).entries()) {
      const { value } = await body.getReader().read();
      assert.equal(new TextDecoder().decode(value), `${i} is `);
    }
    await assert.rejects(textOf(bodies[7]), /it broke off/);
    assert.equal(bodies[8], undefined);
    const texts = await Promise.all(bodies.slice(9).map(textOf));
    assert.deepEqual(
      texts,
      texts.map((_, i) => `${i + 9} is whole`),
    );
  },
);

test("reads no more ahead than it has to", async () => {
  const megabyte = "x".repeat(1024 * 1024);
  /**
   * How many megabytes of an endless body get read while others take their time.
   * @param {number} count
   * @param {number} slow
   */
  const readAhead = async (count, slow) => {
    let read = 0;
    await sendAll(count, (i) => {
      if (i > 0) return i <= slow ? setTimeout(200) : undefined;
      return (function* () {
        for (;;) {
          read += 1;
          yield megabyte;
        }
      })();
    });
    const atOnce = read;
    await setTimeout(50);
    assert.equal(read, atOnce);
    return read;
  };
  assert.equal(await readAhead(6, 5), 0);
  // It ends when no more than six are left, or when it has read 64 MB.
  const [few, many] = await Promise.all([readAhead(20, 5), readAhead(8, 7)]);
  assert.ok(few < 20, `read ${few} MB`);
  assert.ok(many >= 64 && many < 70, `read ${many} MB`);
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
