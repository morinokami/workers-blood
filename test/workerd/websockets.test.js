import assert from "node:assert/strict";
import { test, vi } from "vite-plus/test";
import { eventually, putToSleep, startWorker } from "./harness.js";
import { connect, connectRaw } from "./websocket-client.js";

const server = await startWorker("test/fixtures/websockets", "../listener/wrangler.jsonc");
/** Asks for a WebSocket without being able to use one. */
const upgrade = { headers: { upgrade: "websocket" } };

/** @param {string} path @param {any} [init] */
const text = async (path, init) => (await server.getWorker().fetch(path, init)).text();

/** What the Worker noted when the client `id` was gone. @param {string} id */
const note = (id) =>
  eventually(async () => {
    const note = await text(`/note?id=${id}`);
    assert.ok(note, `there is no note about ${id}`);
    return note;
  });

/** Waits for an exception, which the tail Worker writes to the log. @param {RegExp} pattern */
const thrown = (pattern) =>
  eventually(() =>
    assert.ok(
      server.getLogs().some(({ message }) => pattern.test(message)),
      `${pattern}`,
    ),
  );

/** @param {{ next(): Promise<any> }} client @param {number} count */
async function take(client, count) {
  const messages = [];
  for (let i = 0; i < count; i++) messages.push(await client.next());
  return messages;
}

// In a Worker

test("talks to a client", async () => {
  for (const [path, id] of [
    ["/talk?id=talk", "talk"],
    ["/room?then=stay", "stay"],
  ]) {
    const client = await connect(server, path);
    assert.equal(await client.ask("echo héllo 🩸"), "héllo 🩸");
    assert.equal(await client.ask("echo "), "");
    for (const bytes of [new Uint8Array([0, 255, 7]), new Uint8Array()]) {
      assert.deepEqual(new Uint8Array(await client.ask(bytes)), bytes);
    }
    assert.equal(
      await client.ask('ask {"name":"Ada","asked":9007199254740993}'),
      '{"name":"Ada","asked":9007199254740994}',
    );
    assert.match(await client.ask("try ask Ada"), /^BadJson: the message isn't the expected JSON/);
    client.socket.close(4000, "bye");
    assert.equal(await client.closed(), "4000 bye");
    assert.equal(await note(id), "4000 bye true");
  }
});

test("takes text as it comes", async () => {
  const client = await connectRaw(server, "/talk");
  client.send(1, "echo \u{FEFF}x");
  assert.equal(await client.next(), "\u{FEFF}x");
  client.send(1, Buffer.from([...Buffer.from("echo "), 0xff, 0x41]));
  assert.equal(await client.next(), "\u{FFFD}A");
  client.send(8, "");
  assert.equal(await client.next(), "close");
});

test("exchanges large messages", async () => {
  const client = await connect(server, "/talk");
  const long = "é🩸".repeat(700_000);
  assert.equal(await client.ask(`echo ${long}`), long);
  const bytes = new Uint8Array(6_000_000).map((_, i) => i * 7);
  assert.deepEqual(new Uint8Array(await client.ask(bytes)), bytes);
});

test("closes when the handler ends", async () => {
  for (const path of ["/talk", "/room?then=stay"]) {
    server.clearLogs();
    const client = await connect(server, path);
    client.socket.send("count");
    client.socket.send("return");
    assert.deepEqual(
      await take(client, 1000),
      Array.from({ length: 1000 }, (_, i) => String(i)),
    );
    assert.equal(await client.closed(), "1000");

    const failing = await connect(server, path);
    failing.socket.send("fail on purpose");
    assert.equal(await failing.closed(), "1011");
    await thrown(/^BloodError: failed: on purpose/);

    const trapping = await connect(server, path);
    trapping.socket.send("trap");
    assert.equal(await trapping.closed(), "1011");
    await thrown(/^BloodTrap: bounds_check in websockets_fixture\.obey/);
  }
});

test("closes with a code and a reason", async () => {
  const client = await connect(server, "/talk");
  assert.equal(
    await client.ask("try close-badly"),
    "InvalidAccessError: Invalid WebSocket close code: 1005.",
  );
  assert.match(
    await client.ask(`try close ${"é".repeat(62)}`),
    /^SyntaxError: .* longer than 123 bytes/,
  );
  client.socket.send("close see you");
  assert.equal(await client.closed(), "4001 see you");

  const other = await connect(server, "/talk?id=close-twice");
  other.socket.send("close-twice");
  assert.equal(await other.closed(), "1000");
  assert.equal(await note("close-twice"), "1000  true");
});

test("notices when a client is gone", async () => {
  const leaving = await connectRaw(server, "/talk?id=leaving");
  leaving.socket.destroy();
  assert.match(await note("leaving"), /^1006 WebSocket disconnected .* false$/);

  const confused = await connectRaw(server, "/talk?id=confused");
  confused.send(5, "");
  assert.equal(await confused.next(), "close 1002 Unknown opcode 5");
  assert.match(await note("confused"), /^1006 .*Unknown opcode 5 false$/);

  const chatty = await connectRaw(server, "/talk?id=chatty");
  chatty.send(1, "echo one");
  chatty.send(1, "", 32 * 1024 * 1024 + 1);
  assert.equal(await chatty.next(), "one");
  assert.match(await chatty.next(), /^close 1009 /);
  assert.match(await note("chatty"), /^1006 .*Message is too large.* false$/);
});

test("stops when nobody listens any more", async () => {
  const client = await connect(server, "/push?id=push");
  assert.deepEqual(await take(client, 3), ["0", "1", "2"]);
  client.socket.close();
  assert.equal(await note("push"), "stopped");
});

test("agrees on a protocol", async () => {
  for (const path of ["/protocol", "/room?id=protocol&then=greet"]) {
    const client = await connect(server, path, ["one", "two"]);
    assert.equal(client.socket.protocol, "two");
    assert.match(await client.next(), /^(hi|welcome)$/);
  }
});

test("refuses a request that isn't for a WebSocket", async () => {
  for (const path of ["/talk", "/room?id=refusing"]) {
    const response = await server.fetch(path);
    assert.equal(response.status, 426);
    assert.match(await response.text(), /^there is a WebSocket here/);
  }
});

test("explains what only a Durable Object can do", async () => {
  const why = /only a Durable Object can accept WebSockets: in a Worker, use `workers\.websocket`$/;
  await assert.rejects(text("/accept", upgrade), why);
  const client = await connect(server, "/talk");
  for (const message of ["open", "tags"]) assert.match(await client.ask(`try ${message}`), why);
});

test("talks to many clients at once", async () => {
  for (const path of ["/talk", "/room?id=many"]) {
    const clients = await Promise.all(Array.from({ length: 100 }, () => connect(server, path)));
    const answers = clients.map(async (client, i) => {
      for (let j = 0; j < 20; j++) client.socket.send(`echo ${i}.${j}`);
      return (await take(client, 20)).every((message, j) => message === `${i}.${j}`);
    });
    assert.deepEqual(new Set(await Promise.all(answers)), new Set([true]));
    for (const client of clients) client.socket.close();
  }
});

// As a client

test("connects to other Workers and to Durable Objects", async () => {
  assert.equal(await text("/visit-worker"), "[one, [1, 2]] 4001 bye true");
  assert.equal(await text("/visit-room?id=visited"), "[one, [1, 2]] 4001 bye true");
  const refused = /expected a WebSocket, but the answer has status 200, and nobody reads it$/;
  assert.match(await text("/visit-page?id=page"), refused);
});

test("waits for a client and a server at once", async () => {
  const client = await connect(server, "/relay");
  assert.equal(await client.ask("echo hi"), "hi");
  assert.deepEqual(
    new Uint8Array(await client.ask(new Uint8Array([1, 2]))),
    new Uint8Array([1, 2]),
  );
  client.socket.send("count");
  assert.deepEqual(
    await take(client, 1000),
    Array.from({ length: 1000 }, (_, i) => String(i)),
  );
  client.socket.send("close enough");
  assert.equal(await client.closed(), "1000");

  (await connect(server, "/relay?id=behind")).socket.close();
  assert.equal(await note("behind"), "1001  true");

  const other = await connect(server, "/collect");
  for (const [question, answer] of [
    ["after one?", "two"],
    ["after three?", "four"],
  ]) {
    assert.equal(await other.next(), question);
    other.socket.send(answer);
  }
  assert.equal(await other.next(), "[server: one, client: two, server: three, client: four]");
});

test("connects to the internet", async (t) => {
  /** @type {Request[]} */
  const requests = [];
  // The harness sends what leaves the Worker with this function, which can't open a WebSocket.
  const send = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, request) => {
    requests.push(new Request(url, request));
    return new Response("no", { status: 418 });
  });
  t.onTestFinished(() => send.mockRestore());
  for (const url of [
    "wss://example.com/prices?of=x",
    "ws://example.com/",
    "https://example.com/ws:",
  ]) {
    await assert.rejects(
      text(`/visit?url=${encodeURIComponent(url)}`),
      /but the answer has status 418/,
    );
  }
  assert.deepEqual(
    requests.map(({ url, headers }) => [url, headers.get("upgrade"), headers.get("x-visitor")]),
    [
      ["https://example.com/prices?of=x", "websocket", "Ada"],
      ["http://example.com/", "websocket", "Ada"],
      ["https://example.com/ws:", "websocket", "Ada"],
    ],
  );
});

test("waits no longer than it should for a server and for a message, and leaves the connection open", async () => {
  const [aborted, late] = ["The operation was aborted due to timeout", "nothing arrived in time"];
  assert.match(
    await text("/limited?id=limited"),
    new RegExp(`^true .*TimeoutError: ${aborted}.*TimeoutError: ${late}.*here`),
  );
});

test("closes the connections that a handler leaves open", async () => {
  assert.equal(await text("/leave-open?id=left"), "left");
  assert.equal(await note("left"), "1001  true");
});

// In a Durable Object

test("passes messages on in a room", async () => {
  const ada = await connect(server, "/room?id=friends&name=Ada&tag=lobby&tag=vip");
  const grace = await connect(server, "/room?id=friends&name=Grace&tag=lobby");
  const alan = await connect(server, "/room?id=friends");
  ada.socket.send("tell hi");
  assert.deepEqual(
    [await grace.next(), await alan.next(), await ada.ask("echo mine")],
    ["hi", "hi", "mine"],
  );
  // `WebSockets.Memory` has the same order.
  assert.equal(await ada.ask("open"), "[nobody, Grace, Ada]");
  assert.equal(await ada.ask("tagged lobby"), "[Ada, Grace]");
  assert.equal(await ada.ask("tagged nobody"), "[]");
  assert.equal(await ada.ask("tags"), "[lobby, vip]");
  assert.equal(await alan.ask("tags"), "[]");
  assert.deepEqual([await grace.ask("who"), await grace.ask("who")], ["Grace 1", "Grace 2"]);
  assert.equal(await alan.ask("who"), "nobody");
  assert.match(
    await alan.ask("try receive"),
    /goes to `on_websocket_message` and `on_websocket_close`$/,
  );
});

test("handles the messages of a client one after another, and those of others meanwhile", async () => {
  for (const path of ["/talk", "/room?id=busy"]) {
    const client = await connect(server, path);
    const other = await connect(server, path);
    for (const message of ["nap", "echo 1", "nap", "echo 2"]) client.socket.send(message);
    /** @type {string[]} */
    const order = [];
    await Promise.all([
      take(client, 4).then((messages) => order.push(messages.join(" "))),
      other.ask("echo other").then((message) => order.push(message)),
    ]);
    assert.deepEqual(order, ["other", "awake 1 awake 2"]);
  }
});

test("handles what a client said before it left", async () => {
  const ada = await connect(server, "/room?id=last-words");
  const leaving = await connect(server, "/room?id=last-words&name=Grace&tag=lobby");
  for (const message of ["nap", "tell remember me"]) leaving.socket.send(message);
  leaving.socket.close(4000, "bye");
  assert.equal(await leaving.closed(), "4000 bye");
  assert.deepEqual(await take(ada, 2), [
    "remember me",
    "[Grace] with [lobby]: 4000 bye true, and 1 stay",
  ]);
});

test("says how a client left a room", async () => {
  const ada = await connect(server, "/room?id=leaving");
  const polite = await connect(server, "/room?id=leaving&name=Grace&tag=lobby&tag=vip");
  polite.socket.close(4000, "bye");
  assert.equal(await polite.closed(), "4000 bye");
  assert.equal(await ada.next(), "[Grace] with [lobby, vip]: 4000 bye true, and 1 stay");

  const quiet = await connect(server, "/room?id=leaving");
  quiet.socket.close();
  assert.equal(await quiet.closed(), "1005");
  assert.equal(await ada.next(), "1005  true, and 1 stay");

  (await connectRaw(server, "/room?id=leaving")).socket.destroy();
  assert.match(await ada.next(), /^1006 WebSocket disconnected .* false, and 1 stay$/);

  (await connectRaw(server, "/room?id=leaving")).send(5, "");
  assert.match(await ada.next(), /^1006 .*Unknown opcode 5 false, and 1 stay$/);
});

test("tells an error from a close when there is a handler for it", async () => {
  const ada = await connect(server, "/strict-room?id=x");
  (await connectRaw(server, "/strict-room?id=x&name=Grace&tag=lobby")).send(5, "");
  assert.match(
    await ada.next(),
    /^\[Grace\] with \[lobby\]: error: .*Unknown opcode 5, and 1 stay$/,
  );
  assert.equal(await ada.ask("echo nothing else"), "nothing else");
});

test("sends clients away", async () => {
  const ada = await connect(server, "/room?id=away");
  const other = await connectRaw(server, "/room?id=away&name=Grace&tag=lobby");
  ada.socket.send("send-away enough");
  assert.equal(await other.next(), "close 4001 enough");
  assert.equal(await ada.ask("open"), "[nobody]");
  other.send(8, Buffer.from([4001 >> 8, 4001 & 255]));
  assert.equal(await ada.next(), "[Grace] with [lobby]: 4001  true, and 1 stay");
  ada.socket.send("close you too");
  assert.equal(await ada.closed(), "4001 you too");
});

test("closes well without a handler for it", async () => {
  const client = await connect(server, "/quiet-room?id=x");
  client.socket.send("nobody hears this");
  client.socket.close(4000, "bye");
  assert.equal(await client.closed(), "4000 bye");
  (await connectRaw(server, "/quiet-room?id=x")).send(5, "");
  const other = await connect(server, "/quiet-room?id=x");
  other.socket.close();
  assert.equal(await other.closed(), "1005");
});

test("remembers its clients while it sleeps", async () => {
  server.clearLogs();
  const starts = () => server.getLogs().filter(({ message }) => message === "a room starts").length;
  const ada = await connect(server, "/room?id=sleepy&name=Ada&tag=lobby");
  const grace = await connect(server, "/room?id=sleepy&name=Grace&tag=vip");
  for (let i = 1; i <= 2; i++) {
    await putToSleep(server.getWorker(), "ROOMS", "sleepy");
    assert.equal(await ada.ask("ping"), "pong");
    assert.equal(starts(), i);
    assert.equal(await ada.ask("who"), `Ada ${i}`);
    assert.equal(starts(), i + 1);
  }
  assert.equal(await ada.ask("open"), "[Grace, Ada]");
  assert.deepEqual([await ada.ask("tagged lobby"), await ada.ask("tags")], ["[Ada]", "[lobby]"]);
  ada.socket.send("tell still here?");
  assert.equal(await grace.next(), "still here?");
  await putToSleep(server.getWorker(), "ROOMS", "sleepy");
  grace.socket.close(4000, "no");
  assert.equal(await grace.closed(), "4000 no");
  assert.equal(await ada.next(), "[Grace] with [vip]: 4000 no true, and 1 stay");
});

test("goes on when a handler fails", async () => {
  const client = await connect(server, "/room?id=failing");
  client.socket.send("fail in a room");
  client.socket.send("trap in a room");
  assert.equal(await client.ask("echo still here"), "still here");
});

test("explains limits, and an attachment that isn't as expected", async () => {
  const client = await connect(server, "/room?id=limits&name=Ada");
  assert.match(
    await client.ask(`try answer-by-itself ${"x".repeat(2049)}`),
    /cannot be larger than 2048 bytes/,
  );
  client.socket.send(`answer-by-itself ${"x".repeat(2048)}`);
  assert.equal(await client.ask("x".repeat(2048)), "yes");
  assert.match(
    await client.ask(`try attach ${"x".repeat(17_000)}`),
    /cannot be larger than 16384 bytes/,
  );
  assert.equal(await client.ask("who"), "Ada 1");
  const limits = await client.ask("limits");
  assert.equal(await client.ask("limits-in-memory"), limits);
  assert.deepEqual(
    JSON.parse(limits).map((/** @type {string} */ answer) => answer === "fits"),
    [true, false, true, false, false, false, false, false, false, false],
  );
  client.socket.send("attach text");
  assert.match(await client.ask("try who"), /^BadJson: the attachment isn't the expected JSON/);
  const eleven = (/** @type {(i: number) => string | number} */ tag) =>
    Array.from({ length: 11 }, (_, i) => `tag=${tag(i)}`).join("&");
  await assert.rejects(text(`/room?id=limits&${eleven((i) => i)}`, upgrade), /10/);
  const same = await connect(server, `/room?id=limits&${eleven(() => "same")}`);
  assert.equal(await same.ask("tags"), "[same]");
  await assert.rejects(text(`/room?id=limits&tag=${"x".repeat(257)}`, upgrade), /256/);
});

test("forgets a socket whose client never got it, and sleeps", async () => {
  server.clearLogs();
  const ada = await connect(server, "/room?id=ghosts&name=Ada");
  assert.equal(await text("/room?id=ghosts&then=refuse", upgrade), "");
  await assert.rejects(text("/room?id=ghosts&then=fail", upgrade), /failed after it accepted/);
  await assert.rejects(text("/room?id=ghosts&then=trap", upgrade), /BloodTrap: assertion_failed/);
  assert.equal(await ada.ask("open"), "[Ada]");
  await putToSleep(server.getWorker(), "ROOMS", "ghosts");
  // Nobody said goodbye to Ada either.
  assert.equal(await ada.ask("open"), "[Ada]");
  assert.equal(server.getLogs().filter(({ message }) => message === "a room starts").length, 2);
});
