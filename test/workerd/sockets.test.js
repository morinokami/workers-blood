import assert from "node:assert/strict";
import { once } from "node:events";
import net from "node:net";
import { afterAll, beforeAll, test } from "vite-plus/test";
import tls from "node:tls";
import { promisify } from "node:util";
import { certificate } from "./certificate.js";
import { eventually, startWorker } from "./harness.js";

/** Sends back whatever comes, and hangs up after the client does. */
const echo = net.createServer({ allowHalfOpen: true }, (socket) => {
  socket.on("error", () => {});
  socket.pipe(socket);
});
/** Hangs up in the middle of an answer. */
const rude = net.createServer((socket) => {
  socket.on("error", () => {});
  socket.once("data", () => socket.write("Hel", () => socket.resetAndDestroy()));
});
/** Encrypts after the first message, and says in return what it could read then. */
const cautious = net.createServer((socket) => {
  socket.on("error", () => {});
  socket.once("data", (request) => {
    socket.write(`${String(request)}? `);
    const secure = new tls.TLSSocket(socket, { isServer: true, ...certificate });
    secure.on("error", () => {});
    secure.once("data", (message) => secure.write(`I read ${message}`));
  });
});
/** Has somebody in front of it who adds something to its answer that isn't encrypted. */
const overheard = net.createServer((socket) => {
  socket.on("error", () => {});
  socket.once("data", (request) => socket.write(`${String(request)}? I read nothing`));
});
const silent = net.createServer((socket) => {
  socket.on("error", () => {});
});
/** Counts the connections that are open. */
const counting = net.createServer({ allowHalfOpen: true }, (socket) => {
  socket.on("error", () => {});
  socket.pipe(socket);
});
/** Much more than what comes at once. */
const speech = Array.from({ length: 50_000 }, (_, i) => `${i},`).join("");
/** What the server below noticed. @type {string[]} */
const noticed = [];
const talkative = net.createServer((socket) => {
  noticed.push("a connection");
  socket.on("error", (error) => noticed.push(String(error)));
  socket.end(speech);
});
const encrypted = tls.createServer({ ...certificate, allowHalfOpen: true }, (socket) => {
  socket.on("error", () => {});
  socket.pipe(socket);
});
const servers = [echo, rude, cautious, overheard, silent, counting, talkative, encrypted];

beforeAll(async () => {
  // `localhost` can be `::1` alone, and workerd tries 127.0.0.1 first, where another test may have the same port.
  for (const server of servers) await once(server.listen(0, "127.0.0.1"), "listening");
});
afterAll(() => {
  for (const server of servers) server.close();
});

const server = await startWorker("test/fixtures/sockets");

/**
 * @param {string} path
 * @param {net.Server} to
 * @param {string} [host]
 */
async function ask(path, to, host = "localhost") {
  const { port } = /** @type {net.AddressInfo} */ (to.address());
  return (await server.fetch(`${path}?port=${port}&host=${host}`)).text();
}

test("writes to a server and reads until it hangs up", async () => {
  assert.equal(await ask("/echo", echo), "Hello, world!");
  assert.equal(await ask("/echo", echo, "127.0.0.1"), "Hello, world!");
});

test("connects to an IPv6 address", async () => {
  const other = net.createServer({ allowHalfOpen: true }, (socket) => {
    echo.emit("connection", socket);
  });
  await once(other.listen(0, "::1"), "listening");
  assert.equal(await ask("/echo", other, "::1"), "Hello, world!");
  other.close();
});

test("waits for sockets with a queue", async () => {
  assert.equal(
    await ask("/poll", echo),
    "nothing yet, 0 events, 1 events, 7 true false, 5 bytes, later, 8 false true",
  );
});

test("reads a lot of bytes in their order, with a queue or without", async () => {
  for (const path of ["/listen", "/listen-with-queue"]) {
    noticed.length = 0;
    const heard = await ask(path, talkative);
    // Both are too long for a message, so it only shows where they part.
    let same = 0;
    while (same < heard.length && heard[same] === speech[same]) same++;
    assert.ok(
      heard === speech,
      `${path}: ${heard.length} of ${speech.length} characters came. The first ${same} are right, and then comes ` +
        `"${heard.slice(same, same + 200)}". On the side of the server: ${noticed.join(", ") || "nobody came"}`,
    );
  }
});

test("gets what came without a queue too", async () => {
  assert.equal(await ask("/insist", echo), "at lastmore");
});

test("ends the connections of a handler that is over, whatever became of it", async () => {
  const open = promisify(counting.getConnections.bind(counting));
  for (const path of ["/hold", "/object/hold"]) {
    assert.equal(await ask(path, counting), "forgot it");
    await assert.rejects(ask(path, counting, "localhost&then=trap"), /BloodTrap: bounds_check/);
    await eventually(async () => assert.equal(await open(), 0));
  }
});

test("connects to servers with a certificate", async () => {
  assert.equal(await ask("/encrypted", encrypted), "secret");
  assert.match(await ask("/encrypted", echo), /^failed: .*localhost:/);
  assert.match(await ask("/encrypted", silent), /^failed: localhost:\d+: .*timed out/);
});

test("encrypts a connection that is open already", async () => {
  assert.equal(await ask("/upgrade", cautious), "STARTTLS? I read secret");
  assert.match(
    await ask("/upgrade-early", cautious),
    /^failed: .*can't begin while a read still waits for the server/,
  );
});

test("doesn't take what came before the encryption for encrypted", async () => {
  assert.match(
    await ask("/upgrade", overheard),
    /^failed: .*the server sent more than it should have before the encryption/,
  );
});

test("fails when a server isn't there or breaks off", async () => {
  assert.match(await (await server.fetch("/echo?port=1")).text(), /^failed: .*localhost:1/);
  assert.match(await ask("/echo", rude), /^failed: /);
});
