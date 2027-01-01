import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { Turns } from "../../src/runtime/turns.js";

test("takes turns with a function that calls back", async () => {
  /** @type {unknown[]} */
  const answers = [];
  const turns = new Turns(async (callback) => {
    answers.push(await callback("a", 1), await callback("b", 2));
    return "over";
  });
  assert.equal(await turns.next(), true);
  assert.deepEqual(turns.args, ["a", 1]);
  turns.reply("first");
  assert.equal(await turns.next(), true);
  assert.deepEqual(turns.args, ["b", 2]);
  turns.reply();
  assert.equal(await turns.next(), false);
  assert.equal(turns.value, "over");
  assert.deepEqual(answers, ["first", undefined]);
});

test("never calls back at all, or fails", async () => {
  assert.equal(await new Turns(async () => {}).next(), false);
  await assert.rejects(new Turns(() => Promise.reject(new Error("no"))).next(), /no/);
});

test("lets the callback fail", async () => {
  const turns = new Turns(async (callback) => {
    await callback();
  });
  assert.equal(await turns.next(), true);
  turns.fail(new Error("rolled back"));
  await assert.rejects(turns.next(), /rolled back/);
});

test("does one thing after the other when the callback is called several times at once", async () => {
  const turns = new Turns((callback) => Promise.all([1, 2, 3].map((n) => callback(n))));
  const seen = [];
  while (await turns.next()) {
    const [n] = turns.args;
    seen.push(n);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(turns.args, [n]);
    turns.reply(n * 10);
  }
  assert.deepEqual(seen, [1, 2, 3]);
  assert.deepEqual(turns.value, [10, 20, 30]);
});

test("has all calls fail when nobody takes turns any more", async () => {
  /** @type {(n: number) => Promise<unknown>} */
  let call = async () => {};
  const turns = new Turns((callback) => {
    call = callback;
    return Promise.allSettled([callback(1), callback(2)]);
  });
  assert.equal(await turns.next(), true);
  const reason = new Error("over");
  turns.end(reason);
  assert.equal(await turns.next(), false);
  assert.deepEqual(turns.value, [
    { status: "rejected", reason },
    { status: "rejected", reason },
  ]);
  await assert.rejects(call(3), reason);
});

test("tells what became of the call once the callback has its answer", async () => {
  /** @param {() => Promise<unknown>} finish */
  const overWhileBusy = async (finish) => {
    const turns = new Turns((callback) => {
      void callback(1);
      void callback(2);
      return finish();
    });
    assert.equal(await turns.next(), true);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual([turns.busy, turns.args], [true, [1]]);
    turns.reply();
    assert.equal(turns.busy, false);
    return turns;
  };
  const done = await overWhileBusy(async () => "over");
  assert.equal(await done.next(), false);
  assert.equal(done.value, "over");
  const failed = await overWhileBusy(() => Promise.reject(new Error("took too long")));
  await assert.rejects(failed.next(), /took too long/);
});
