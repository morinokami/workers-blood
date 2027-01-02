import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { setTimeout } from "node:timers/promises";
import { eventually, startWorker } from "./harness.js";

const server = await startWorker("test/fixtures/workflows", "engine.jsonc");

/** @param {string} path */
async function text(path) {
  return (await server.fetch(path)).text();
}

/**
 * Creates an instance that goes through a case of the fixture.
 * @param {import("vite-plus/test").TestContext} t
 * @param {string} name of the case
 * @param {{ id?: string, nap?: number, prepare?: (engine: any) => Promise<void> }} [options]
 */
async function start(t, name, { id = name.replaceAll(" ", "-"), nap = 0, prepare } = {}) {
  const worker = server.getWorker();
  const instance = await worker.introspectWorkflowInstance("CASES", id);
  t.onTestFinished(() => instance.dispose());
  if (prepare) await instance.modify(prepare);
  assert.equal(await text(`/create?case=${encodeURIComponent(name)}&id=${id}&nap=${nap}`), id);
  const run = {
    /** Asks the fixture to do something with the instance. @param {string} what */
    tell: (what) => text(`/${what}${what.includes("?") ? "&" : "?"}id=${id}`),
    status: () => run.tell("status"),
    /** @param {string} state */
    until: (state) =>
      eventually(async () => assert.equal((await run.status()).split(" ")[0], state)),
    /** @param {string} step */
    untilDone: (step) => instance.waitForStepResult({ name: step }),
    /** What the instance noted. */
    async notes() {
      const { NOTES } = /** @type {any} */ (await worker.getEnv());
      return ((await NOTES.get(id)) ?? "").split("\n").slice(0, -1);
    },
    /** @param {string} line */
    untilNoted: (line) =>
      eventually(async () => {
        const notes = await run.notes();
        assert.ok(notes.includes(line), `"${line}" isn't among the notes: ${notes}`);
      }),
  };
  return run;
}

const SHOP = ["starts", "orders", "counts", "1 of 2", "counts", "2 of 2", "packs"];
// An integer that JavaScript's numbers can't hold gets through every step, but Cloudflare can't keep it in an output.
const SHOP_ENDS = [
  "wakes with Result.Ok { value: () }",
  "Order { id: 9007199254740993, items: [a, ü] }",
  "TypeError | the output of a workflow can't have an integer past 2^53: write it as text | 500 | false",
];

test("takes several instances through their steps", async (t) => {
  const runs = await Promise.all(
    ["one", "two", "three"].map((id) => start(t, "shop", { id, nap: 100 })),
  );
  for (const run of runs) {
    await run.until("State.Complete");
    assert.deepEqual(await run.notes(), [...SHOP, ...SHOP_ENDS]);
    assert.equal(await run.status(), 'State.Complete ["a","ü"]');
  }
});

test("goes on after a pause without doing its steps again", async (t) => {
  const run = await start(t, "shop", { id: "paused", nap: 2000 });
  await run.untilDone("pack");
  assert.equal(await run.status(), "State.Running nothing");
  assert.equal(await run.tell("pause"), "ok");
  await run.until("State.Paused");
  await setTimeout(2000);
  assert.equal(await run.status(), "State.Paused nothing");
  assert.deepEqual(await run.notes(), SHOP);
  assert.equal(await run.tell("resume"), "ok");
  await run.until("State.Complete");
  assert.deepEqual(await run.notes(), [...SHOP, "starts", "1 of 2", "2 of 2", ...SHOP_ENDS]);
});

test("finishes a step before it pauses", async (t) => {
  const run = await start(t, "works", { id: "paused-at-work", nap: 2000 });
  await run.untilNoted("attempt");
  assert.equal(await run.tell("pause"), "ok");
  assert.equal(await run.status(), "State.WaitingForPause nothing");
  await run.until("State.Paused");
  assert.deepEqual(await run.notes(), ["attempt", "end of 1"]);
  assert.equal(await run.tell("resume"), "ok");
  await run.until("State.Complete");
  assert.deepEqual(await run.notes(), ["attempt", "end of 1", "goes on"]);
});

test("ends in its sleep when it is terminated, and can start over", async (t) => {
  const run = await start(t, "shop", { id: "terminated", nap: 1000 });
  await run.untilDone("pack");
  assert.equal(await run.tell("terminate"), "ok");
  await setTimeout(1100);
  assert.equal(await run.status(), "State.Terminated nothing");
  assert.deepEqual(await run.notes(), SHOP);
  await assert.rejects(run.tell("terminate"), /cannot_terminate/);
  assert.equal(await run.tell("restart"), "ok");
  await run.untilNoted(SHOP_ENDS[2]);
  assert.deepEqual(await run.notes(), [...SHOP, ...SHOP, ...SHOP_ENDS]);
});

test("ends at work when it is terminated", async (t) => {
  const run = await start(t, "works", { id: "terminated-at-work", nap: 1000 });
  await run.untilNoted("attempt");
  assert.equal(await run.tell("terminate"), "ok");
  await setTimeout(1100);
  assert.equal(await run.status(), "State.Terminated nothing");
  assert.deepEqual(await run.notes(), ["attempt"]);
});

test("starts over while it works", async (t) => {
  const run = await start(t, "works", { id: "restarted-at-work", nap: 1000 });
  await run.untilNoted("attempt");
  assert.equal(await run.tell("restart"), "ok");
  await run.untilNoted("goes on");
  assert.deepEqual(await run.notes(), ["attempt", "attempt", "end of 2", "goes on"]);
});

test("tries a step again until it works", async (t) => {
  const run = await start(t, "fails twice");
  await run.until("State.Complete");
  assert.deepEqual(await run.notes(), ["attempt", "attempt", "attempt"]);
  assert.equal(await run.status(), 'State.Complete "attempt 3"');
});

test("counts the attempts at a step, and goes on with that after a pause", async (t) => {
  const run = await start(t, "counts", { nap: 1000 });
  await run.untilNoted("attempt 2");
  assert.equal(await run.tell("pause"), "ok");
  await run.until("State.Paused");
  assert.equal(await run.tell("resume"), "ok");
  await run.until("State.Complete");
  const again = ["before: 0", "attempt 3", "attempt 4", "another step: 1", "after: 0"];
  assert.deepEqual(await run.notes(), ["before: 0", "attempt 1", "attempt 2", ...again]);
});

test("counts an attempt whose time was over before it began", async (t) => {
  const run = await start(t, "counts on");
  await run.until("State.Complete");
  assert.deepEqual(await run.notes(), ["attempt 1", "attempt 3"]);
});

test("waits longer before every retry when it is told to", async (t) => {
  const run = await start(t, "tries patiently");
  await run.until("State.Complete");
  const times = (await run.notes()).map(Number);
  assert.equal(times.length, 6);
  // Before the second retry, it waits 600 ms and 1,200 ms.
  const [constant, linear] = [times[2] - times[1], times[5] - times[4]];
  assert.ok(linear - constant > 300, `${constant} and ${linear} ms`);
});

test("fails with the last failure of a step", async (t) => {
  const run = await start(t, "fails for good");
  await run.until("State.Errored");
  assert.deepEqual(await run.notes(), [
    "attempt",
    "attempt",
    "Result.Err { error: Flaky: attempt 2 failed }",
  ]);
  assert.equal(await run.status(), "State.Errored BloodError: it ends here");
});

test("doesn't try a step again that says so", async (t) => {
  const run = await start(t, "gives up");
  await run.until("State.Errored");
  const outcome = "Result.Err { error: the card was declined }";
  assert.deepEqual(await run.notes(), ["attempt", outcome, "attempt"]);
  assert.equal(await run.status(), "State.Errored BloodError: the card was declined");
});

test("makes room for the next attempt when one takes too long", async (t) => {
  const sleeps = await start(t, "sleeps too long");
  const fetches = await start(t, "fetches too long");
  const insists = await start(t, "goes on too long");
  await sleeps.until("State.Complete");
  assert.deepEqual(await sleeps.notes(), ["attempt", "attempt"]);
  assert.equal(await sleeps.status(), "State.Complete 2");
  await fetches.until("State.Complete");
  const outcome =
    "Result.Err { error: TimeoutError: the attempt took longer than the step's timeout }";
  assert.deepEqual(await fetches.notes(), ["attempt", outcome, "still busy", "attempt"]);
  assert.equal(await fetches.status(), "State.Complete 2");
  await insists.until("State.Complete");
  assert.deepEqual(await insists.notes(), ["attempt", "still busy", "attempt"]);
  assert.equal(await insists.status(), "State.Complete 2");
});

test("goes on when every attempt took too long", async (t) => {
  const run = await start(t, "always too long");
  await run.until("State.Complete");
  const outcome = "Result.Err { error: WorkflowTimeoutError: Execution timed out after 500ms }";
  assert.deepEqual(await run.notes(), ["attempt", "attempt", outcome, "goes on"]);
});

test("has the next attempt wait for the same call", async (t) => {
  const run = await start(t, "waits for a call once more");
  await run.until("State.Complete");
  assert.deepEqual(await run.notes(), ["attempt", "attempt"]);
  assert.equal(await run.status(), 'State.Complete "here it is"');
});

test("hears what comes after a step that listened for too long", async (t) => {
  const run = await start(t, "listens too long");
  await run.until("State.Complete");
  // The step's own `receive` neither takes the first message nor ends the last `receive` when its time is over.
  const outcome = "Result.Err { error: WorkflowTimeoutError: Execution timed out after 300ms }";
  const heard = ["at once", "later"].map(
    (text) => `Option.Some { value: Message.Text { 0: ${text} } }`,
  );
  assert.deepEqual(await run.notes(), [outcome, ...heard]);
});

test("fails with a result that has no JSON form", async (t) => {
  const run = await start(t, "has no JSON");
  await run.until("State.Complete");
  const why = "Error | SyntaxError: Unexpected end of JSON input | 500 | false";
  assert.deepEqual(await run.notes(), ["attempt", "attempt", why, "goes on"]);
});

test("ends with a trap", async (t) => {
  for (const name of ["traps", "traps in a step"]) {
    const run = await start(t, name);
    await run.until("State.Errored");
    assert.deepEqual(await run.notes(), ["attempt"]);
    assert.match(
      await run.status(),
      /^State.Errored BloodTrap: bounds_check in workflows_fixture\.trap/,
    );
  }
});

test("waits for events", async (t) => {
  const run = await start(t, "waits");
  assert.equal(await run.tell("say?type=words&words=well+done"), "ok");
  await setTimeout(100);
  assert.deepEqual(await run.notes(), []);
  assert.equal(await run.tell("pay"), "ok");
  await run.untilNoted("Order { id: 9007199254740993, items: [ü] } well done");
  assert.equal(await run.tell("say?type=payment&words=in+words"), "ok");
  await run.until("State.Errored");
  const [, timeout] = await run.notes();
  assert.equal(
    timeout,
    "Result.Err { error: WorkflowTimeoutError: Execution timed out after 50ms }",
  );
  const why =
    "BadJson: the event payment isn't the expected JSON: expected Order, found Token.Str at byte 0";
  assert.equal(await run.status(), `State.Errored BloodError: ${why}`);
});

test("fails in the same way when it runs again", async (t) => {
  const run = await start(t, "goes on after failures", { nap: 2000 });
  const failures = [
    "WorkflowTimeoutError | Execution timed out after 10ms | 500 | false",
    "WorkflowTimeoutError | Execution timed out after 10ms | 500 | false",
    "Error | no luck | 500 | false",
    "Error | WorkflowTimeoutError: Execution timed out after 5ms | 500 | false",
    "Error | Execution timed out after 5ms | 500 | false",
    "Error | Aborting engine: no luck | 500 | false",
    "Error | StepError: Aborting engine: no luck | 500 | false",
  ];
  await run.untilNoted(failures[6]);
  assert.deepEqual(await run.notes(), failures);
  assert.equal(await run.tell("pause"), "ok");
  await run.until("State.Paused");
  assert.equal(await run.tell("resume"), "ok");
  await run.until("State.Errored");
  assert.deepEqual(await run.notes(), [...failures, ...failures]);
  assert.equal(await run.status(), "State.Errored BloodError: the end");
});

test("passes null on", async (t) => {
  const run = await start(t, "nothing");
  assert.equal(await run.tell("say?type=nothing"), "ok");
  await run.until("State.Complete");
  assert.deepEqual(await run.notes(), ["Option.None", "Option.None"]);
  assert.equal(await run.status(), "State.Complete nothing");
});

test("knows its ID, its parameters and the time", async (t) => {
  const began = Date.now();
  const run = await start(t, "facts", { id: "Facts_1-a" });
  await run.until("State.Errored");
  const [id, order, created, slept] = await run.notes();
  assert.equal(id, "Facts_1-a");
  assert.equal(order, "9007199254740993");
  assert.ok(Number(created) >= began && Number(created) <= Date.now(), created);
  assert.equal(slept, "true");
  assert.match(await run.status(), /^State.Errored BloodError: .*in the past/);
});

test("tells an instance which schedule it was created for", async () => {
  // The engine here creates no instances on a schedule. This calls the workflow the way it does.
  const { CASE } = /** @type {any} */ (await server.getWorker().getEnv());
  const scheduledTime = Date.UTC(2027, 0, 2, 6);
  const schedule = { cron: "0 6 * * *", scheduledTime };
  // Cloudflare doesn't say what it gives an instance that has no parameters.
  for (const payload of [undefined, null, {}]) {
    const event = { instanceId: "on-a-schedule", timestamp: new Date(), payload, schedule };
    assert.equal(await CASE.run(event, {}), `0 6 * * * ${scheduledTime}`);
  }
});

test("says what isn't of the type that it should have", async (t) => {
  const run = await start(t, "shop", {
    id: "changed",
    prepare: (engine) => engine.mockStepResult({ name: "order" }, ["not", "an", "order"]),
  });
  await run.until("State.Errored");
  const why =
    "BadJson: the result of the step order isn't the expected JSON: expected Order, found";
  assert.ok(
    (await run.status()).startsWith(`State.Errored BloodError: ${why}`),
    await run.status(),
  );

  const { CASES } = /** @type {any} */ (await server.getWorker().getEnv());
  await CASES.create({ id: "strange", params: "a case" });
  const reason = /what the workflow was started with isn't the expected JSON/;
  await eventually(async () => assert.match(await text("/status?id=strange"), reason));
});

test("takes a long name and a large result", async (t) => {
  const run = await start(t, "goes to the limits");
  await run.until("State.Errored");
  assert.deepEqual(await run.notes(), ["1048574"]);
  assert.match(await run.status(), /^State.Errored BloodError: Step name "x+" exceeds max length/);
});

test("says with its status why an instance can't be had", async (t) => {
  const run = await start(t, "works", { id: "only_1" });
  await run.until("State.Complete");
  const again = await server.fetch("/create?case=works&id=only_1");
  assert.equal(again.status, 409);
  assert.match(await again.text(), /already exists/);
  assert.equal((await server.fetch("/create?case=works&id=a+b")).status, 400);
  for (const what of ["status", "pause", "resume", "restart", "terminate", "pay"]) {
    assert.equal((await server.fetch(`/${what}?id=missing`)).status, 404, what);
  }
  await assert.rejects(
    text("/nobody"),
    /the Worker's configuration has neither a binding nor an export called NOBODY/,
  );
  assert.match(await text("/create?case=works"), /^[0-9a-f-]{36}$/);
});

test("knows every state that an instance can be in", async () => {
  const waits = ["queued", "running", "waiting", "waitingForPause", "paused"];
  const states = [...waits, "complete", "errored", "terminated", "rollingBack", "unknown"];
  const known = await Promise.all(states.map((state) => text(`/state?id=${state}`)));
  assert.deepEqual(
    known,
    states.map((state) => `State.${state[0].toUpperCase()}${state.slice(1)}`),
  );
});
