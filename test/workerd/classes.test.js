import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { startWorker } from "./harness.js";

const server = await startWorker("test/fixtures/classes", "old.jsonc");

/**
 * @param {string} path
 * @param {any} [init]
 */
async function text(path, init) {
  const response = await server.getWorker().fetch(path, init);
  return response.text();
}

test("calls methods of the default entrypoint and of another one", async () => {
  assert.equal(await text("/call"), "5 Point { x: 11, y: 2 }");
  const { SELF, ADMIN } = /** @type {any} */ (await server.getWorker().getEnv());
  assert.equal(await SELF.add(40, 2), 42);
  assert.equal(await SELF.version(), "1.0");
  assert.equal(JSON.stringify(await ADMIN.move({ x: 1, y: 2 }, 3)), '{"x":4,"y":2}');
  assert.equal(await ADMIN.nothing(), undefined);
});

test("passes failures of a call on", async () => {
  await assert.rejects(text("/call-fails"), /-3 is negative/);
  await assert.rejects(
    text("/call-badly"),
    /argument 0 of add isn't the expected JSON: expected i64, found/,
  );
  await assert.rejects(text("/call-missing"), /subtract/);
  await assert.rejects(text("/object-fails"), /it broke/);
  await assert.rejects(text("/object-traps"), /bounds_check/);
  assert.equal(await text("/call"), "5 Point { x: 11, y: 2 }");
});

test("has calls and reads on their way at once, and passes their failures on later", async () => {
  const { messages, ...rest } = JSON.parse(await text("/start"));
  assert.deepEqual(rest, { count: 25, moved: { x: 11, y: 2 }, status: 503 });
  assert.equal(messages[0], "-3 is negative");
  assert.match(messages[1], /subtract/);
  assert.match(messages[2], /what version returned isn't the expected JSON: expected i64/);
  assert.match(messages[3], /neither a binding nor an export called NOWHERE/);
});

test("asks a layer around calls for what it starts too", async () => {
  assert.equal(await text("/start/layer"), "2.0 5");
});

test("can leave while calls are on their way", async () => {
  // The second time, the program has the same instance again.
  for (let i = 0; i < 2; i++) assert.equal(await text("/start-and-leave"), "gone");
});

test("passes the status of a failure on, so that it makes no difference where it happens", async () => {
  for (const path of ["/sell", "/sell/service", "/sell/object"]) {
    const response = await server.getWorker().fetch(path);
    assert.deepEqual([response.status, await response.text()], [409, "tea is sold out\n"], path);
  }
  assert.equal(await text("/open"), "Error 503 ShopError.Closed");
  const { ADMIN } = /** @type {any} */ (await server.getWorker().getEnv());
  await assert.rejects(async () => ADMIN.sell("tea"), /tea is sold out/);
});

test("sends requests to an entrypoint", async () => {
  assert.equal(await text("/admin"), "POST /some/path hello");
  assert.equal(await text("/fetch-all"), "[GET /a , TypeError, GET /b ]");
});

test("finds Durable Objects by name and by ID", async () => {
  assert.equal(await text("/object?name=ada"), "64 true ada object ada");
  assert.equal(await text("/object?name=grace"), "64 true grace object grace");
  assert.equal(await text("/new-object"), "true -");
});

test("finds the Worker's own classes without a binding", async () => {
  assert.equal(await text("/own-classes"), "true grace Point { x: 11, y: 2 }");
  await assert.rejects(
    text("/unconfigured"),
    /the Worker's configuration has neither a binding nor an export called Unconfigured/,
  );
  const old = server.getWorker("old").fetch("/own-classes");
  await assert.rejects(
    old,
    /has no binding called Echo\. With a compatibility date before 2025-11-17, the Worker needs one/,
  );
});

test("streams through a Durable Object", async () => {
  assert.equal(await text("/stream", { method: "POST", body: "whisper" }), "WHISPER");
});

test("runs on a schedule", async () => {
  const worker = server.getWorker();
  const scheduledTime = new Date(Date.UTC(2026, 11, 24));
  assert.equal((await worker.scheduled({ cron: "*/5 * * * *", scheduledTime })).outcome, "ok");
  const logged = server.getLogs().map(({ message }) => message);
  const tick =
    "{\n  message: 'tick',\n  fields: { cron: '*/5 * * * *', time: '2026-12-24T00:00:00Z' }\n}";
  assert.ok(logged.includes(tick), logged.join("\n"));
  assert.equal((await worker.scheduled({ cron: "0 0 1 1 *" })).outcome, "exception");
});

test("starts a Durable Object before its first event", async () => {
  server.clearLogs();
  await text("/object?name=new");
  assert.deepEqual(
    server.getLogs().map(({ message }) => message),
    ["starts"],
  );
  const { ECHOES } = /** @type {any} */ (await server.getWorker().getEnv());
  await assert.rejects(
    async () => ECHOES.getByName("new").start(),
    /does not implement the method "start"/,
  );
});
