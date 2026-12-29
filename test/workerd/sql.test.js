import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { startWorker } from "./harness.js";

const server = await startWorker("test/fixtures/sql", "client.jsonc");

const wait = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** @param {string} path */
async function text(path) {
  return (await server.getWorker("sql").fetch(path)).text();
}

const EVERYWHERE = [
  "values",
  "integers",
  "rows",
  "changes",
  "batches",
  "scripts",
  "errors",
  "limits",
];

for (const name of [...EVERYWHERE, "only-d1", "no-transactions"]) {
  test(`D1: ${name}`, async () => assert.equal(await text(`/d1?do=${name}`), "fine"));
}

for (const name of [...EVERYWHERE, "only-storage", "transactions", "in-objects"]) {
  test(`Storage: ${name}`, async () =>
    assert.equal(await text(`/bank?name=${name}&do=${name}`), "fine"));
}

test("Storage: all of a transaction happens or nothing", async () => {
  const { BANKS } = await server.getWorker("sql").getEnv();
  const bank = BANKS.getByName("rpc");
  await bank.transfer("ada", "bob", 3);
  // Bob gets the money first, and has to give it back.
  await assert.rejects(bank.transfer("ada", "bob", 8), /the database failed: Error.Constraint/);
  assert.equal(await text("/bank?name=rpc&do=money"), "ada7 bob3");
});

test("Storage: other events wait until a transaction is over", async () => {
  assert.equal(await text("/bank?name=wait&do=money"), "ada10 bob0");
  const moved = text("/bank?name=wait&do=move");
  await wait(150);
  assert.match(await text("/bank?name=wait&do=money"), /^ada10 bob[12]$/);
  assert.equal(await moved, "ada10 bob2");
});

test("Storage: a trap undoes the transaction, and nothing before it", async () => {
  await assert.rejects(text("/bank?name=trap&do=trap"), /BloodTrap: assertion_failed in \w/);
  assert.equal(await text("/bank?name=trap&do=money"), "ada11 bob0");
});

test("Storage: a trap undoes two kinds of transactions, one inside the other", async () => {
  for (const name of ["trap-in-sql", "trap-around-sql"]) {
    await assert.rejects(
      text(`/bank?name=${name}&do=${name}`),
      /BloodTrap: assertion_failed in \w/,
    );
    const started = performance.now();
    assert.equal(await text(`/bank?name=${name}&do=money`), "ada10 bob0");
    // While one of them is open, the object takes nothing else, for up to 30 seconds.
    assert.ok(performance.now() - started < 10_000);
  }
});

test("Storage: a transaction that nobody ends is undone with the event", async () => {
  assert.equal(await text("/bank?name=forget&do=forget"), "ada11 bob1");
  assert.equal(await text("/bank?name=forget&do=money"), "ada10 bob0");
});

test("Storage: a client that leaves doesn't interrupt anything", async () => {
  assert.equal(await text("/bank?name=leave&do=money"), "ada10 bob0");
  await server.getWorker("client").fetch("/?name=leave&do=move");
  await wait(600);
  assert.equal(await text("/bank?name=leave&do=money"), "ada10 bob2");
});

test("Storage: an object that starts again migrates only what is new", async () => {
  await text("/bank?name=start&do=move");
  await server.getWorker("sql").evictDurableObject("BANKS", { name: "start" });
  assert.equal(await text("/bank?name=start&do=money"), "ada10 bob2");
});

test("the log says why a query failed, but not with which values", async () => {
  for (const path of ["/d1?do=mistakes", "/bank?name=log&do=mistakes"]) {
    server.clearLogs();
    assert.equal(await text(path), "fine");
    const logged = server.getLogs().filter(({ message }) => message.includes("workers.sql"));
    // Many a program counts on it that a name can be taken.
    assert.deepEqual(
      logged.map(({ level }) => level),
      ["debug", "error", "error"],
    );
    const [taken, syntax, many] = logged.map(({ message }) => message);
    assert.match(
      taken,
      /UNIQUE constraint failed: keys.key.*sql: 'INSERT INTO keys VALUES \(\?, \?\)'/s,
    );
    assert.match(
      syntax,
      /near "keys": syntax error at offset 14:.*sql: 'SELECT \? FORM keys WHERE key = \?'/s,
    );
    assert.match(
      many,
      /at most 100 parameters: split it, .* in a sql.batch\(\).*sql: 'DELETE FROM keys/s,
    );
    assert.ok(![taken, syntax, many].join().includes("secret"));
  }
});

/** What can't work, whatever the query is, and what the log says about it. */
const UNUSABLE = {
  "/d1?do=forget":
    /D1 has no transactions that stay open: use sql.batch\(\), which does everything or nothing/,
  "/d1?binding=NO_DB&do=money":
    /the Worker's configuration has neither a binding nor an export called NO_DB/,
  "/d1?binding=BANKS&do=money": /database.prepare is not a function/,
  "/no-object?do=money": /only the handlers of a Durable Object have storage/,
  "/no-object?do=forget": /only the handlers of a Durable Object have storage/,
  "/without-sql?name=x&do=money": /SQL is not enabled for this Durable Object class/,
  "/without-sql?name=x&do=forget": /SQL is not enabled for this Durable Object class/,
};

for (const [path, reason] of Object.entries(UNUSABLE)) {
  test(`the log says why ${path} fails`, async () => {
    server.clearLogs();
    await assert.rejects(text(path), /the database failed: Error.Usage/);
    assert.match(server.getLogs()[0].message, reason);
  });
}
