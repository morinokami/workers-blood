import assert from "node:assert/strict";
import { beforeAll, test } from "vite-plus/test";
import { eventually, startWorker } from "./harness.js";

const server = await startWorker("test/fixtures/storage");

/** The namespaces of the fixture's classes. @type {any} */
let env;
beforeAll(async () => (env = await server.getWorker().getEnv()));

// `OLD_MEMOS` is a class without SQLite, whose storage works in another way.
for (const memos of ["MEMOS", "OLD_MEMOS"]) {
  const memo = (/** @type {string} */ name) => env[memos].getByName(name);

  test(`${memos}: answers like the layer in memory`, async () => {
    const answers = await memo("answers").answers();
    assert.deepEqual(answers, [
      "missing: Option.None Option.None",
      "null: Option.Some { value: Option.None }",
      "deleted: true false",
      "bytes: Option.Some { value: [1, 255] } Option.Some { value: [] }",
      'all: [(bytes, Value.Bytes { 0: [1, 255] }), (no bytes, Value.Bytes { 0: [] }), (text, Value.Json { 0: "hello" })]',
      "not a number: BadJson: the value of text isn't the expected JSON: expected i64, found Token.Str at byte 0",
      "not JSON: TypeError: the value of bytes is bytes: read it with get_bytes",
      "not all JSON: TypeError: the value of bytes is bytes: read it with get_bytes",
      "not bytes: TypeError: the value of text isn't bytes: read it with get",
      "refuses what isn't JSON: true",
      "list: ['', 'a', 'b/1', 'b/10', 'b/2', 'z', 'é']",
      "list: ['b/1', 'b/10', 'b/2']",
      "list: []",
      "list: ['b/10', 'b/2', 'z', 'é']",
      "list: ['b/2', 'z', 'é']",
      "list: ['a', 'b/1', 'b/10', 'b/2', 'z', 'é']",
      "list: ['', 'a', 'b/1', 'b/10']",
      "list: []",
      "list: ['b/1', 'b/10']",
      "list: ['b/10', 'b/2']",
      "list: ['', 'a', 'b/1']",
      "list: ['', 'a', 'b/1', 'b/10', 'b/2', 'z', 'é']",
      "list: ['é', 'z', 'b/2']",
      "list: ['b/2', 'b/10']",
      "list: TypeError: List limit must be positive.",
      "list: TypeError: Value out of range. Must be between -2147483648 and 2147483647 (inclusive).",
      "list: TypeError: List limit must be positive.",
      "list: TypeError: list() cannot be called with both start and startAfter values.",
      "moved: true Option.Some { value: Timestamp { ns: 4000000000000000000 } }",
      "no alarm: Option.None",
      "BadJson: the value of kept isn't the expected JSON: expected str, found Token.Number at byte 0: kept and an alarm",
      "in between: true undone",
      "Cannot call deleteAll() within a transaction: kept and an alarm",
      "there is no transaction to end",
      "still there: kept and an alarm",
      "empty: ",
    ]);
    assert.deepEqual(await memo("answers").answersInMemory(), answers);
  });

  test(`${memos}: shares its values with JavaScript`, async () => {
    assert.deepEqual(await memo("shared").writeForJavaScript(), [
      "bytes: Value.Bytes { 0: [1, 2] }",
      "float: Value.Number { 0: 1e300 }",
      "list: Value.List { 0: [Value.Number { 0: 1.0 }, Value.Number { 0: 2.0 }] }",
      "text: Value.Text { 0: hello }",
      "thing: Value.Object { 0: [(name, Value.Text { 0: é }), (small, Value.Number { 0: -5.0 }), " +
        "(large, Value.BigInt { 0: 9007199254740993 }), (ratio, Value.Number { 0: 0.5 }), " +
        "(tags, Value.List { 0: [Value.Text { 0: a }] }), (next, Value.Null)] }",
      "yes: Value.Bool { 0: true }",
      "Value.Text { 0: Uint8Array }",
    ]);
    await memo("shared").deleteAll();
    assert.deepEqual(await memo("shared").readFromJavaScript(), [
      "buffer: Value.Bytes { 0: [0, 0] }",
      'date: Value.Json { 0: "1970-01-01T00:00:01.000Z" }',
      "map: Value.Json { 0: {} }",
      'thing: Value.Json { 0: {"name":"ada","small":1,"large":-9223372036854775808,"ratio":1e+21,"extra":null} }',
      "Option.Some { value: Thing { name: ada, small: 1, large: -9223372036854775808, ratio: 1e21, " +
        "tags: [], next: Option.None } }",
    ]);
  });

  test(`${memos}: takes one event at a time, unless that waits for something else`, async () => {
    const countToTen = (/** @type {string} */ name, /** @type {number} */ ms) =>
      Promise.all(Array.from({ length: 10 }, () => memo(name).count(ms)));
    assert.deepEqual(
      (await countToTen("counted", 0)).sort((a, b) => a - b),
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
    );
    assert.notDeepEqual(
      (await countToTen("overtaken", 50)).sort((a, b) => a - b),
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
    );
  });

  test(`${memos}: keeps what a handler wrote, but nothing of a transaction that fails`, async () => {
    const everything = "one, two and an alarm";
    /** How the handler ends, the error, and what it leaves behind without and with a transaction. */
    const endings = /** @type {const} */ ([
      ["finish", undefined, everything, everything],
      ["fail", /it failed/, everything, ""],
      ["trap", /assertion_failed/, everything, ""],
      // Writes that follow each other get to the disk together, or not at all.
      ["abort", /it was aborted/, "", ""],
      ["wait and abort", /it was aborted/, "one", ""],
    ]);
    for (const [how, error, without, within] of endings) {
      for (const transactions of memos === "MEMOS" ? [0, 1, 2] : [0, 1]) {
        const name = `${how} ${transactions}`;
        const writing = memo(name).writeIn(transactions, how);
        await (error ? assert.rejects(writing, error, name) : writing);
        assert.equal(await memo(name).look(), transactions > 0 ? within : without, name);
      }
    }
  });

  test(`${memos}: goes on with a transaction when one inside it fails`, async () => {
    await memo("around").writeAround();
    assert.equal(await memo("around").look(), "after, before");
  });

  test(`${memos}: takes no other event while a transaction is open`, async () => {
    /** What another event finds first of what this one writes. */
    const firstSight = async (/** @type {any} */ memo) => {
      for (;;) {
        const keys = await memo.look();
        if (keys) return keys;
      }
    };
    const [apart] = await Promise.all([firstSight(memo("apart")), memo("apart").writeSlowly(500)]);
    assert.equal(apart, "half");
    const [together] = await Promise.all([
      firstSight(memo("together")),
      memo("together").writeTogether(500),
    ]);
    assert.equal(together, "half, other half");
  });

  test(`${memos}: doesn't wait in a transaction for what was started before it`, async () => {
    const refused =
      "this was started before the transaction, and Cloudflare may hold its result back until that is over: " +
      "wait for it before the transaction, or start it inside";
    const nested = memos === "MEMOS";
    assert.deepEqual(await memo("waiting").waitInside(nested), [
      // Whether the result is there makes no difference.
      `long before: ${refused}`,
      `before: ${refused}`,
      "inside: []",
      ...(nested ? [`before the one inside: ${refused}`, "after the one inside: []"] : []),
      "after it: [] []",
    ]);
  });

  test(`${memos}: has an alarm go off, and again when its handler fails`, async () => {
    const rings = async (
      /** @type {string} */ name,
      /** @type {number} */ ms,
      /** @type {number} */ times,
    ) => {
      await memo(name).setAlarmIn(ms);
      return eventually(async () => {
        const rings = await memo(name).rings();
        assert.equal(rings.length, times);
        return rings;
      });
    };
    // How often it was tried again, whether it is the time that was set, and which alarm is set by then.
    assert.deepEqual(await rings("soon", 100, 2), ["0 true Option.None", "1 true Option.None"]);
    assert.deepEqual(await rings("long ago", -100_000, 1), ["0 true Option.None"]);
  });
}

test("refuses a transaction inside another one in a class without SQLite", async () => {
  const memo = env.OLD_MEMOS.getByName("nested");
  await assert.rejects(
    memo.writeIn(2, "finish"),
    /a transaction inside another one takes a class with SQLite storage/,
  );
  assert.equal(await memo.look(), "");
});

test("deletes tables with everything else", async () => {
  assert.deepEqual(await env.MEMOS.getByName("tables").deleteTable(), [1, 0]);
});

test("finishes what a handler began when the client is gone", async () => {
  for (const path of ["apart", "together"]) {
    await assert.rejects(
      server.fetch(`/${path}?name=left ${path}&ms=1000&patience=500`),
      /TimeoutError/,
    );
  }
  for (const name of ["left apart", "left together"]) {
    await eventually(async () =>
      assert.equal(await env.MEMOS.getByName(name).look(), "half, other half"),
    );
  }
});

test("stores 8 MB at a key, but no more, like the layer in memory", async () => {
  const memo = env.MEMOS.getByName("large");
  for (const put of ["putLarge", "putLargeInMemory"]) {
    // The key has a few bytes too.
    assert.ok(await memo[put](8 * 1024 * 1024 - 10));
    await assert.rejects(memo[put](8 * 1024 * 1024 + 30), /string or blob too big: SQLITE_TOOBIG/);
  }
});

test("keeps everything when an object stops, and is there when it starts again", async () => {
  // A stub in Node would keep the object from stopping.
  const starts = async () => (await server.fetch("/start?name=a&patience=10000")).text();
  assert.equal(await starts(), "Option.Some { value: 1 }");
  assert.equal(await starts(), "Option.Some { value: 1 }");
  await server.getWorker().evictDurableObject("STARTERS", { name: "a" });
  assert.equal(await starts(), "Option.Some { value: 2 }");
});

test("says what is missing", async () => {
  await assert.rejects(
    server.fetch("/outside"),
    /only the handlers of a Durable Object have storage/,
  );
  await assert.rejects(
    env.STARTERS.getByName("b").setAlarmIn(100),
    /must have an alarm\(\) handler/,
  );
});
