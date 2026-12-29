import assert from "node:assert/strict";
import { afterEach, test, vi } from "vite-plus/test";
import { setImmediate } from "node:timers/promises";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { websockets } from "../../src/runtime/bindings/websockets.js";
import { Event as WorkerEvent } from "../../src/runtime/event.js";

afterEach(() => {
  vi.useRealTimers();
});

const newEvent = () => new WorkerEvent("fetch", { owner: "", env: {}, ctx: {} });
const event = newEvent();

/** A connection of the event, on which messages arrive at once. */
class FakeSocket extends EventTarget {
  /** With which code it was closed. @type {unknown[]} */
  closed = [];

  accept() {}

  /** What Cloudflare does with the compatibility flag `pedantic_wpt`. @param {number} [code] */
  close(code) {
    if (code !== undefined && code !== 1000 && code < 3000)
      throw new DOMException("no such code", "InvalidAccessError");
    this.closed.push(code);
  }

  /** @param {...string} messages */
  get(...messages) {
    for (const data of messages) this.dispatchEvent(Object.assign(new Event("message"), { data }));
  }

  end() {
    this.dispatchEvent(
      Object.assign(new Event("close"), { code: 1000, reason: "", wasClean: true }),
    );
  }
}

async function connect(to = event) {
  const socket = /** @type {any} */ (new FakeSocket());
  await websockets.connect(to, 101, /** @type {any} */ ({ webSocket: socket }));
  return socket;
}

setFlagsFromString("--expose-gc");
const collectGarbage = runInNewContext("gc");

/** What Blood does. @type {(...args: Parameters<typeof websockets.receive>) => Promise<unknown>} */
const receive = async (...args) =>
  (await websockets.receive(...args)) ?? websockets.receive(...args);

test("takes what arrived in order, from the sockets that are asked for", async () => {
  const [one, other] = [await connect(), await connect()];
  one.get("1", "2");
  other.get("3");
  one.get("4");
  assert.deepEqual(await receive(event, undefined, other, one), [one, "1"]);
  assert.deepEqual(await receive(event, undefined, other), [other, "3"]);
  assert.deepEqual(await receive(event, undefined, one), [one, "2"]);
  assert.deepEqual(await receive(event, undefined, one), [one, "4"]);
  const next = receive(event, undefined, one, other);
  other.get("5");
  assert.deepEqual(await next, [other, "5"]);
  one.end();
  one.get("6");
  for (let i = 0; i < 2; i++) assert.deepEqual(await receive(event, undefined, one), [one]);
});

test("waits no longer than it should, and loses nothing that comes later", async () => {
  vi.useFakeTimers();
  const [one, other] = [await connect(), await connect()];
  const inTime = receive(event, 100, one);
  vi.advanceTimersByTime(99);
  one.get("1");
  assert.deepEqual(await inTime, [one, "1"]);
  const late = receive(event, 100, one);
  vi.advanceTimersByTime(99);
  // Something else doesn't start the time again.
  other.get("2");
  await setImmediate();
  vi.advanceTimersByTime(1);
  one.get("3");
  await assert.rejects(late, { name: "TimeoutError" });
  assert.deepEqual(await receive(event, 100, one), [one, "3"]);
  // By now, the time of all of these is over.
  const last = receive(event, undefined, one);
  vi.advanceTimersByTime(1000);
  one.get("4");
  assert.deepEqual(await last, [one, "4"]);
  assert.deepEqual(await receive(event, undefined, other), [other, "2"]);
});

test("goes on listening for whoever asks after a call that Blood no longer waits for", async () => {
  vi.useFakeTimers();
  const socket = await connect();
  const first = websockets.receive(event, 100, socket);
  const next = receive(event, undefined, socket);
  vi.advanceTimersByTime(100);
  socket.get("1");
  assert.deepEqual(await next, [socket, "1"]);
  await assert.rejects(async () => first, { name: "TimeoutError" });
  const second = websockets.receive(event, undefined, socket);
  socket.get("2");
  await second;
  assert.deepEqual(await receive(event, undefined, socket), [socket, "2"]);
});

test("isn't held up by a client that sends very much", async () => {
  const [client, server] = [await connect(), await connect()];
  const start = performance.now();
  const next = receive(event, undefined, server);
  for (let i = 0; i < 200_000; i++) {
    client.get("x");
    await Promise.resolve();
  }
  server.get("1");
  assert.deepEqual(await next, [server, "1"]);
  for (let i = 0; i < 20_000; i++) {
    server.get("2");
    await receive(event, undefined, server);
  }
  for (let i = 0; i < 200_000; i++) await receive(event, undefined, client);
  // It takes minutes when each message moves all the later ones, or when somebody looks at all of them each time.
  const ms = performance.now() - start;
  assert.ok(ms < 10_000, `${ms} ms`);
});

test("keeps nothing that comes when the event is over", async () => {
  const over = newEvent();
  const socket = await connect(over);
  /** @type {WeakRef<ArrayBuffer>[]} */
  const messages = [];
  const get = () => {
    const message = new ArrayBuffer(8);
    messages.push(new WeakRef(message));
    socket.dispatchEvent(Object.assign(new Event("message"), { data: message }));
  };
  get();
  over.end();
  assert.deepEqual(socket.closed, [undefined]);
  get();
  await setImmediate();
  collectGarbage();
  assert.deepEqual(
    messages.map((message) => message.deref()),
    [undefined, undefined],
  );
  // The other side is still there.
  socket.end();
});
