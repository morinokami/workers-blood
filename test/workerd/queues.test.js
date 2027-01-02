import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { eventually, startWorker } from "./harness.js";

const server = await startWorker("test/fixtures/queues", "elsewhere.jsonc");

/**
 * Calls a method of the Worker.
 * @param {string} method
 * @param {unknown[]} args
 */
const call = async (method, ...args) =>
  /** @type {any} */ (await server.getWorker().getExport())[method](...args);

/**
 * What the consumer noted about a message, as soon as the queue has delivered it.
 * @param {string} text
 */
async function noted(text) {
  const { NOTES } = /** @type {any} */ (await server.getWorker().getEnv());
  return eventually(async () => {
    const note = await NOTES.get(`got ${text}`);
    assert.ok(note, `nobody got "${text}"`);
    return note;
  });
}

/**
 * Hands the Worker a batch the way a queue does. Returns what it told the queue.
 * @param {string} queue
 * @param {unknown[]} bodies
 */
async function deliver(queue, ...bodies) {
  server.clearLogs();
  const messages = bodies.map((body, i) => ({
    id: `${i + 1}`,
    timestamp: new Date(0),
    attempts: 1,
    body,
  }));
  const { outcome, explicitAcks, retryMessages } = await call("queue", queue, messages);
  return { outcome, acked: explicitAcks, retried: retryMessages };
}

/** @param {string} level */
const logged = (level) =>
  server.getLogs().flatMap((log) => (log.level === level ? [log.message] : []));

/**
 * What the Worker in JavaScript logs about messages of every kind, sorted.
 * @param {string} binding
 */
async function everyKind(binding) {
  server.clearLogs();
  await call("sendEveryKind", binding);
  await eventually(() => assert.equal(logged("log").length, 7));
  return logged("log").sort();
}

test("takes whatever isn't text or bytes for JSON", async () => {
  const bytes = [new Uint8Array([0, 255]), new Uint16Array([1]).buffer];
  const values = [
    { a: [1, null, "é"] },
    5,
    null,
    true,
    2n ** 64n,
    [new Date(0)],
    new Map([["a", 1]]),
  ];
  assert.equal((await deliver("anything", "héllo", "", ...bytes, ...values)).outcome, "ok");
  assert.equal(
    await noted("something"),
    "[Body.Text { 0: héllo }, Body.Text { 0:  }, Body.Bytes { 0: [0, 255] }, Body.Bytes { 0: [1, 0] }, " +
      'Body.Json { 0: {"a":[1,null,"é"]} }, Body.Json { 0: 5 }, Body.Json { 0: null }, Body.Json { 0: true }, ' +
      'Body.Json { 0: 18446744073709551616 }, Body.Json { 0: ["1970-01-01T00:00:00.000Z"] }, Body.Json { 0: {} }]',
  );
});

test("decodes JSON however it was sent, and says what is wrong with it", async () => {
  const bytes = new TextEncoder().encode('{"id":"c","total":3}');
  const good = [
    { id: "a", total: 1 },
    '{"id":"b","total":2}',
    bytes,
    { id: "d", total: 2n ** 62n },
  ];
  assert.deepEqual(await deliver("orders", ...good, { id: 5 }, new Uint8Array([255])), {
    outcome: "ok",
    acked: ["1", "2", "3", "4"],
    retried: [{ msgId: "5" }, { msgId: "6" }],
  });
  assert.equal(await noted("order 4"), "Order { id: d, total: 4611686018427387904 }");
  const [wrongType, notText] = logged("error");
  assert.match(
    wrongType,
    /BadJson: message 5 isn't the expected JSON: field `id`: expected str, found Token.Number/,
  );
  assert.match(notText, /BadJson: message 6 isn't UTF-8/);
});

test("decides about each message by itself, also when one traps", async () => {
  const bodies = [
    "ok",
    "fail",
    "trap",
    "ack, fail",
    "ack, trap",
    "retry, ack",
    "retry, trap",
    "ok",
  ];
  assert.deepEqual(await deliver("each", ...bodies), {
    outcome: "ok",
    acked: ["1", "4", "5", "8"],
    retried: [
      { msgId: "2" },
      { msgId: "3" },
      { msgId: "6", delaySeconds: 2 },
      { msgId: "7", delaySeconds: 2 },
    ],
  });
  // After a trap, the program starts again with what is left.
  assert.deepEqual(logged("info"), [
    "got [1, 2, 3, 4, 5, 6, 7, 8]",
    "got [4, 5, 6, 7, 8]",
    "got [6, 7, 8]",
    "got [8]",
  ]);
  const errors = logged("error");
  assert.deepEqual(
    errors.map((error) => /id: '(\d)'/.exec(error)?.[1]),
    ["2", "3", "4", "5", "7"],
  );
  assert.match(
    errors[0],
    /message: 'a message failed',\s+fields: \{ queue: 'each', id: '2', attempts: 1, error: 'as told' \}/,
  );
  assert.match(errors[1], /fields: \{[^]*BloodTrap: assertion_failed in queues_fixture\.work/);
  assert.deepEqual(logged("warn"), []);

  assert.deepEqual(await deliver("each", "trap"), {
    outcome: "ok",
    acked: [],
    retried: [{ msgId: "1" }],
  });
  assert.deepEqual(logged("info"), ["got [1]"]);
  assert.deepEqual(await deliver("each", "ask", "trap", "ask"), {
    outcome: "ok",
    acked: ["1", "3"],
    retried: [{ msgId: "2" }],
  });
});

test("comes to an end when it traps at the same message again", async () => {
  const twice = { id: "1", timestamp: new Date(0), attempts: 1, body: "trap" };
  const { outcome, retryMessages } = await call("queue", "each", [twice, twice]);
  assert.deepEqual([outcome, retryMessages], ["ok", [{ msgId: "1" }]]);
  const retried = [{ msgId: "1" }];
  assert.deepEqual(await deliver("the first again", "ok", "ok"), {
    outcome: "exception",
    acked: [],
    retried,
  });
  assert.deepEqual(logged("info"), ["got [1, 2]", "got [2]"]);
});

test("doesn't let a message without a JSON form get in the way of the others", async () => {
  /** @type {any} */
  const loop = {};
  loop.loop = loop;
  assert.deepEqual(await deliver("each", loop, "ok"), {
    outcome: "ok",
    acked: ["2"],
    retried: [{ msgId: "1" }],
  });
  assert.match(logged("error").join(), /id: '1'[^]+circular structure/);
});

test("leaves the messages without a decision to the outcome of the event", async () => {
  const inOrder = (/** @type {string[]} */ ...bodies) => deliver("one after another", ...bodies);
  assert.deepEqual(await inOrder("ok", "ack", "retry", "ok"), {
    outcome: "ok",
    acked: ["2"],
    retried: [{ msgId: "3", delaySeconds: 2 }],
  });
  assert.deepEqual(await inOrder("ack", "fail", "ok"), {
    outcome: "exception",
    acked: ["1"],
    retried: [],
  });
  assert.deepEqual(await inOrder("ack", "trap", "ok"), {
    outcome: "exception",
    acked: ["1"],
    retried: [],
  });
  assert.deepEqual(await deliver("traps after each", "ok", "ok"), {
    outcome: "exception",
    acked: ["1"],
    retried: [],
  });
  assert.deepEqual(logged("info"), ["got [1, 2]"]);
});

test("decides about all messages that have no decision yet", async () => {
  const later = { delaySeconds: 5 };
  assert.deepEqual(await deliver("all", "ack", "retry", "ok"), {
    outcome: "ok",
    acked: ["1"],
    retried: [
      { msgId: "2", ...later },
      { msgId: "3", ...later },
    ],
  });
  assert.deepEqual(await deliver("all", "retry", "ok", "ok"), {
    outcome: "ok",
    acked: ["2", "3"],
    retried: [{ msgId: "1", delaySeconds: 2 }],
  });
  // It doesn't matter that the handler fails afterwards.
  const acked = ["1", "2", "3"];
  assert.deepEqual(await deliver("all", "ok", "ok", "fail"), {
    outcome: "exception",
    acked,
    retried: [],
  });
  assert.deepEqual(logged("warn"), []);
});

test("fails when a decision is about no message of the batch", async () => {
  assert.deepEqual(await deliver("someone else's", "ok"), {
    outcome: "exception",
    acked: [],
    retried: [],
  });
  await assert.rejects(call("ackNothing"), /has no method ack/);
});

test("sends text in the form that JavaScript's `send` takes by itself", async () => {
  assert.deepEqual(await everyKind("PRETENDED"), [
    "bytes [ 104, 105 ]",
    "bytes [ 104, 255 ]",
    "json ",
    "json héllo",
    "json null",
    "json { id: 'b', total: 1 }",
    "v8 { id: 'a', total: 9007199254740993n }",
  ]);
});

test("gives a message the delay that is its own", async () => {
  server.clearLogs();
  await call("sendRequests", "DELAYED");
  await eventually(() => assert.deepEqual(logged("log"), ["0 2 undefined 4"]));
});

// From here on, messages go through a real queue. Their traces in the log would confuse the tests above.

test("sends text, JSON and bytes", async () => {
  await call("sendEveryKind", "JOBS");
  const text = await noted("héllo");
  assert.match(
    text,
    /^Message { id: [0-9a-f]{32}, .*, attempts: 1, body: Body.Text { 0: héllo } }$/,
  );
  const sentAt = Number(/timestamp: Timestamp { ns: (\d+) }/.exec(text)?.[1]) / 1e6;
  assert.ok(Math.abs(sentAt - Date.now()) < 30_000, `sent at ${sentAt}`);
  assert.match(await noted("h\ufffd"), /body: Body.Bytes { 0: \[104, 255\] } }$/);
  assert.match(await noted(""), /body: Body.Text { 0:  } }$/);
  assert.match(await noted("hi"), /body: Body.Bytes { 0: \[104, 105\] } }$/);
  for (const json of ['{"id":"a","total":9007199254740993}', '{"id":"b","total":1}', "null"]) {
    assert.ok((await noted(json)).endsWith(`body: Body.Json { 0: ${json} } }`));
  }
});

test("keeps all of a text", async () => {
  // With `contentType: "text"`, it would end before U+0000.
  await call("send", "JOBS", ["a\0b"]);
  assert.match(await noted("a\0b"), /body: Body.Text { 0: a\0b } }$/);
});

test("reaches a consumer in JavaScript", async () => {
  assert.deepEqual(await everyKind("ELSEWHERE"), [
    "",
    "[ 104, 105 ]",
    "[ 104, 255 ]",
    "héllo",
    "null",
    "{ id: 'a', total: 9007199254740993n }",
    "{ id: 'b', total: 1 }",
  ]);
});

test("holds a message back for as long as it is told", async () => {
  const sent = Date.now();
  await call("send", "JOBS", ["late"], 3);
  await noted("late");
  assert.ok(Date.now() - sent >= 3000, `it took ${Date.now() - sent} ms`);
});

test("holds each message back for a time of its own", async () => {
  const sent = Date.now();
  await call("sendRequests", "JOBS");
  const arrived = [];
  for (const text of ["at once", '{"id":"soon","total":1}', "at last"]) {
    await noted(text);
    arrived.push(Date.now() - sent);
  }
  const [first, second, third] = arrived;
  assert.ok(first < 4000 && second >= 2000 && third >= 4000, `it took ${arrived.join()} ms`);
});

test("gets a message again when its handler failed", async () => {
  server.clearLogs();
  await call("send", "JOBS", ["fail once"]);
  const note = await noted("fail once");
  assert.match(note, /attempts: 2/);
  const run = `got [${/id: (\w+)/.exec(note)?.[1]}]`;
  assert.deepEqual(logged("info"), [run, run]);
});

test("fails when there is no such queue, or when the queue refuses a message", async () => {
  await assert.rejects(
    call("send", "MISSING", ["x"]),
    /the Worker's configuration has neither a binding nor an export called MISSING/,
  );
  await call("send", "JOBS", []);
  // The layer in memory has the same limits.
  await call("limits", "JOBS");
});
