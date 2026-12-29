import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { startWorker } from "./harness.js";

const server = await startWorker("examples/workflows");

/**
 * Signs up, and returns the instance of the workflow, the mail that it sent, and the path of the link in there.
 * @param {import("vite-plus/test").TestContext} t
 * @param {string} address
 * @param {(engine: any) => Promise<void>} [prepare]
 */
async function signUp(t, address, prepare = async () => {}) {
  const signUps = await server.getWorker().introspectWorkflow("TEST_Signup");
  t.onTestFinished(() => signUps.dispose());
  await signUps.modifyAll(prepare);
  const response = await server.fetch("/", { method: "POST", body: address });
  assert.equal(response.status, 202);
  assert.equal(await response.text(), "look into your mail\n");

  const [instance] = await signUps.get();
  const id = encodeURIComponent(String(await instance.waitForStepResult({ name: "ask" })));
  const found = await server.fetch(
    `/cdn-cgi/local/explorer/api/local/email/sending?email_id=${id}`,
  );
  const { result: mail } = /** @type {any} */ (await found.json());
  return {
    instance,
    mail,
    link: /^If you do, tell us here: http:\/\/localhost:8787(\S+)\n/.exec(mail.text)?.[1] ?? "",
  };
}

/** The addresses on the list. */
async function readers() {
  const { READERS } = /** @type {{ READERS: KVNamespace }} */ (await server.getWorker().getEnv());
  return (await READERS.list()).keys.map((key) => key.name);
}

test("puts whoever presses the button behind the link on the list", async (t) => {
  const { instance, mail, link } = await signUp(t, "ada@example.com");
  assert.deepEqual(
    [mail.from, mail.to],
    ['"The newsletter" <news@example.com>', ["ada@example.com"]],
  );
  const page = await server.fetch(link);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<form method="post"><button>/);
  assert.deepEqual(await readers(), []);

  const answer = await server.fetch(link, { method: "POST" });
  assert.equal(await answer.text(), "welcome\n");
  await instance.waitForStatus("complete");
  assert.deepEqual(await readers(), ["ada@example.com"]);
  assert.equal((await server.fetch(link, { method: "POST" })).status, 410);
});

test("takes whoever sends a mail off the list", async () => {
  const mail = {
    from: "ada@example.com",
    raw: "From: ada@example.com\r\nMessage-ID: <1@example.com>\r\n\r\n",
  };
  const lost = await server.getWorker().email({ ...mail, to: "news@example.com" });
  assert.equal(lost.rejectReason, "nobody reads this mail");
  assert.deepEqual(await readers(), ["ada@example.com"]);

  const result = await server.getWorker().email({ ...mail, to: "leave@example.com" });
  assert.equal(result.outcome, "ok");
  assert.deepEqual(await readers(), []);
});

test("forgets whoever doesn't answer in time", async (t) => {
  const forget = (/** @type {any} */ engine) => engine.forceEventTimeout({ name: "the answer" });
  const { instance, link } = await signUp(t, "bob@example.com", forget);
  await instance.waitForStatus("complete");
  const answer = await server.fetch(link, { method: "POST" });
  assert.equal(await answer.text(), "this link was used already, or is too old\n");
  assert.deepEqual(await readers(), []);
});

test("refuses what it can't use", async () => {
  const nonsense = await server.fetch("/", { method: "POST", body: "ada" });
  assert.equal(nonsense.status, 400);
  assert.equal(await nonsense.text(), "that isn't an address\n");
  assert.equal((await server.fetch("/no-such-link", { method: "POST" })).status, 404);
  assert.equal((await server.fetch("/")).status, 404);
});
