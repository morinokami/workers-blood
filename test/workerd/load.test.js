import assert from "node:assert/strict";
import { beforeAll, test } from "vite-plus/test";
import { setTimeout } from "node:timers/promises";
import { eventually, putToSleep, startWorker } from "./harness.js";
import { connect } from "./websocket-client.js";

const server = await startWorker(
  "test/fixtures/load",
  "shared.jsonc",
  "client.jsonc",
  "counted.jsonc",
  "../listener/wrangler.jsonc",
);
/** When the client got the answer of a handler that would go on for a minute. The last tests see what becomes of it. */
let answered = 0;
/** What comes of the things that take minutes in a Durable Object. @type {Map<string, Promise<string>>} */
const stuck = new Map();
beforeAll(async () => {
  for (const path of ["/stuck/asking", "/stuck/sleeping", "/stuck-start"]) {
    stuck.set(
      path,
      server
        .getWorker("load")
        .fetch(path)
        .then((response) => response.text(), String),
    );
  }
  for (const path of ["/slowest-after", "/slowest-after-stream"]) {
    assert.equal(await (await server.getWorker("load").fetch(path)).text(), "done");
  }
  const client = await connect(server, "/slowest-after-socket");
  client.socket.close();
  await client.closed();
  answered = performance.now();
});

/**
 * What `climb` in the fixture finds when nobody else touches its memory.
 * @param {number} depth
 * @param {{ value: number }} seed
 * @returns {string}
 */
function climb(depth, seed) {
  const draw = (/** @type {number} */ limit) =>
    (seed.value = (seed.value * 48_271) % 2_147_483_647) % limit;
  const mark = draw(256);
  draw(8);
  const above = depth > 0 ? climb(depth - 1, seed) : "";
  draw(8);
  return `${above} ${depth}:${mark}=${mark * 2048}`;
}

/**
 * Sends many requests that overlap in a random order, and returns what is wrong with the answers.
 * @param {string} name
 */
async function findWrong(name) {
  const worker = server.getWorker(name);
  /** @type {string[]} */
  const wrong = [];
  const ask = async (/** @type {number} */ seed) => {
    try {
      const text = await (await worker.fetch(`/climb?seed=${seed}`)).text();
      if (text !== climb(6, { value: seed })) wrong.push(text);
    } catch (error) {
      const { message, cause } = /** @type {Error} */ (error);
      wrong.push(`${message} (${String(cause)})`);
    }
  };
  // On macOS, 128 connections can wait for a server to take them. When there are more, some of them fail.
  for (const first of [1, 101]) {
    await Promise.all(Array.from({ length: 100 }, (_, i) => ask(first + i)));
  }
  return wrong;
}

test("keeps the memory of requests that overlap apart", async () => {
  assert.deepEqual(await findWrong("load"), []);
  // Without this, the test could be one that never fails.
  assert.notDeepEqual(await findWrong("shared"), []);
});

test("uses an instance again unless it is broken or has grown", async () => {
  const worker = server.getWorker("counted");
  const count = async () => Number(await (await worker.fetch("/count")).text());
  const get = async (/** @type {string} */ path) => (await worker.fetch(path)).text();
  // All of them have to be there before the first one ends, on a busy computer too.
  const getAtOnce = (/** @type {number} */ times) =>
    Promise.all(Array.from({ length: times }, () => get("/wait?ms=500")));

  for (let i = 0; i < 3; i++) await get("/wait?ms=1");
  assert.equal(await count(), 1);
  await getAtOnce(30);
  assert.equal(await count(), 30);
  // 16 of them were kept.
  await getAtOnce(30);
  assert.equal(await count(), 44);

  assert.equal(await get("/grow"), "8000000");
  await assert.rejects(get("/trap"), /BloodTrap: bounds_check in \w/);
  await getAtOnce(16);
  assert.equal(await count(), 46);
});

/**
 * Has a client leave before its request is done. Returns a function that looks up what the Worker noted about it.
 * @param {string} path
 */
async function leave(path) {
  const key = crypto.randomUUID();
  assert.equal(await (await server.getWorker("client").fetch(`${path}?key=${key}`)).text(), "left");
  const { DONE } = /** @type {any} */ (await server.getWorker("load").getEnv());
  return () => DONE.get(key);
}

test("stops where it waits when nobody waits for the answer any more", async () => {
  const noted = await leave("/slow");
  await setTimeout(500);
  assert.equal(await noted(), null);
});

test("goes on when the client leaves after the answer", async () => {
  const noted = await leave("/slow-after");
  await eventually(async () => assert.equal(await noted(), "went on"));
});

test("notices that a client is gone when it writes or listens", async () => {
  // A Durable Object goes on, and comes to that only afterwards.
  for (const path of [
    "/drip",
    "/one-drop",
    "/late/drip",
    "/late/one-drop",
    "/late/page",
    "/late/talk",
  ]) {
    const noted = await leave(path);
    // These would come to an end by themselves after 10 seconds, and find out then.
    await eventually(async () => assert.equal(await noted(), "stopped", path), 5);
  }
});

test("finishes a call whose caller is gone", async () => {
  const noted = await leave("/call");
  await eventually(async () => assert.equal(await noted(), "answered"));
});

test("ends a handler that goes on for too long after the answer", async () => {
  const reason =
    /^Error: the handler went on for 30 seconds after the answer, and Cloudflare allows no more/;
  // After a whole answer, a stream and a WebSocket.
  await eventually(
    () => assert.equal(server.getLogs().filter(({ message }) => reason.test(message)).length, 3),
    40,
  );
  const seconds = (performance.now() - answered) / 1000;
  assert.ok(seconds > 28.5 && seconds < 31, `after ${seconds} seconds`);
});

test("ends what takes a Durable Object too long, and leaves nothing behind", async () => {
  for (const path of ["/stuck/asking", "/stuck/sleeping"]) {
    assert.equal(
      await stuck.get(path),
      "BloodError: a transaction took 30 seconds, and Cloudflare allows no more",
    );
    assert.equal(
      await (await server.getWorker("load").fetch(`${path}?left`)).text(),
      "Option.None",
    );
    await putToSleep(server.getWorker("load"), "LATE", path);
  }
  assert.equal(
    await stuck.get("/stuck-start"),
    "BloodError: `on_start` took 30 seconds, and Cloudflare allows no more",
  );
});
