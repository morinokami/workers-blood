import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import { buffer, json } from "node:stream/consumers";
import { test } from "vite-plus/test";
import { eventually, startWorker } from "./harness.js";

const worker = await startWorker(
  "test/fixtures/fetch",
  "upstream.jsonc",
  "../listener/wrangler.jsonc",
);

/**
 * @param {string} path
 * @param {RequestInit} [init]
 */
async function get(path, init) {
  const response = await worker.fetch(path, /** @type {any} */ (init));
  return { status: response.status, headers: response.headers, text: await response.text() };
}

/** @param {any} body */
const post = (body) => ({ method: "POST", body });

/** A form with files, which the `fetch` of Wrangler doesn't know what to do with. @param {FormData} form */
async function multipart(form) {
  const { headers, body } = new Response(form);
  const type = /** @type {string} */ (headers.get("content-type"));
  return { ...post(await buffer(/** @type {any} */ (body))), headers: { "content-type": type } };
}

test("reads bodies as text, bytes, JSON and forms", async () => {
  assert.equal((await get("/echo", post("héllo 🩸"))).text, "héllo 🩸");
  assert.equal((await get("/echo", post(""))).text, "");

  const bytes = crypto.getRandomValues(new Uint8Array(65_536));
  const large = new Uint8Array(3_000_000).map((_, i) => bytes[i % 65_536]);
  const response = await worker.fetch("/bytes", post(large));
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), large);

  const json = await get("/json", post('{"title":"milk","tags":["a","b"]}'));
  assert.equal(json.text, '{"title":"milk","tags":["a","b"]}');
  assert.equal(json.headers.get("content-type"), "application/json");

  const form = await get("/form", post(new URLSearchParams({ a: "1 + 1", "b&": "é" })));
  assert.equal(form.text, "Form { fields: [(a, 1 + 1), (b&, é)] }");
  const withFile = new FormData();
  withFile.append("title", "A cat");
  withFile.append("photo", new Blob(["GIF89a&x=1"]), "cat.gif");
  const refused = await get("/form", await multipart(withFile));
  assert.deepEqual(
    [refused.status, refused.text],
    [
      415,
      "the form has to come as application/x-www-form-urlencoded, and not as multipart/form-data\n",
    ],
  );
  assert.equal(
    (await get("/form/photo", await multipart(withFile))).text,
    "Value.Text { 0: A cat } cat.gif 10",
  );
  const withoutFile = worker.getWorker().fetch("/form/photo", await multipart(new FormData()));
  await assert.rejects(withoutFile, /TypeError: get is null or undefined/);
});

test("answers 400 to a body that isn't the expected JSON", async () => {
  const { status, text } = await get("/json", post('{"title":3}'));
  assert.equal(status, 400);
  assert.equal(
    text,
    "BadJson: the body isn't the expected JSON: field `title`: expected str, found Token.Number at byte 9\n",
  );
  assert.equal((await get("/json", post("\xff"))).status, 400);
});

test("sees the request's method, URL and headers", async () => {
  const { text } = await get("/request?a=1&q=a%20b+c", {
    method: "PUT",
    headers: { "x-test": "yes" },
  });
  assert.match(text, /^PUT http:\/\/[^/]+\/request\?a=1&q=a%20b\+c a b c yes$/);
  assert.match((await get("/request", { method: "PURGE" })).text, /^PURGE /);
});

test("keeps repeated response headers apart", async () => {
  assert.deepEqual((await get("/cookies")).headers.getSetCookie(), ["a=1; Path=/, x", "b=2"]);
});

test("answers with the status of the error a handler fails with", async () => {
  const missing = await get("/missing");
  assert.deepEqual([missing.status, missing.text], [404, "no such note\n"]);
  const sold = await get("/shop?state=sold-out");
  assert.deepEqual([sold.status, sold.text], [409, "ShopError.SoldOut\n"]);
  for (const status of [200, 499])
    assert.equal((await get(`/status?is=${status}`)).text, "another server's answer\n");
  // Responses with these statuses can't have a text.
  for (const status of [204, 205, 304]) {
    const empty = await get(`/status?is=${status}`);
    assert.deepEqual([empty.status, empty.text], [status, ""]);
  }
  for (const status of [0, 101, 199, 500, 600]) {
    await assert.rejects(
      worker.getWorker().fetch(`/status?is=${status}`),
      /BloodError: another server's answer$/,
      `${status}`,
    );
  }
});

test("fails like JavaScript does when the error is the Worker's own", async () => {
  const error = await worker
    .getWorker()
    .fetch("/broken")
    .catch((e) => e);
  assert.equal(error.stack, "BloodError: a secret detail");
  await assert.rejects(worker.getWorker().fetch("/shop"), /BloodError: ShopError.Db/);
});

test("reports a trap in Blood's terms, and is fine afterwards", async () => {
  for (let i = 0; i < 3; i++) {
    const error = await worker
      .getWorker()
      .fetch("/trap")
      .catch((e) => e);
    assert.equal(error.name, "BloodTrap");
    // In an optimized program, one function can have become part of another.
    assert.match(error.message, /^bounds_check in fetch_fixture\.(handle|main)$/);
    assert.match(error.stack, /^BloodTrap: .*\n +at fetch_fixture\.(handle|main) \(/);
    assert.equal((await get("/")).text, "Hello from Blood!\n");
  }
  await assert.rejects(
    worker.getWorker().fetch("/sinks"),
    /the stack is full \(see --stack\) in fetch_fixture\.sink/,
  );
});

test("refuses headers and statuses that HTTP doesn't allow", async () => {
  await assert.rejects(worker.getWorker().fetch("/bad-header"), /Invalid header value/);
  await assert.rejects(worker.getWorker().fetch("/bad-status"), /Response.*status/);
});

test("passes a body on without reading it", async () => {
  assert.equal((await get("/pass-on", post("as it is"))).text, "as it is");
  assert.equal((await get("/pass-on")).text, "");
  await assert.rejects(worker.getWorker().fetch("/read-twice", post("once")), /already been/);
  // A handler that goes on for hours would run out of memory if Blood kept what is used up.
  for (const first of ["read", "store", "send", "tee", "cancel", "to JavaScript"]) {
    const twice = worker.getWorker().fetch(`/use-twice?first=${first}`);
    await assert.rejects(
      twice,
      /TypeError: reference \d+ is gone: .* it is a body that was used before\. A body can be used once: `body\.tee\(\)` makes two/,
      first,
    );
  }
});

/**
 * Has Blood send a request to the other Worker.
 * @param {string} how
 * @param {string} [to]
 * @param {any} [init]
 */
const sendOn = (how, to = "/", init) => {
  const query = new URLSearchParams({ how, to });
  return worker.getWorker().fetch(`/on?${query.toString()}`, { redirect: "manual", ...init });
};
/** What the other Worker says about it. @param {Parameters<typeof sendOn>} request */
const arrived = async (...request) => /** @type {any} */ (await (await sendOn(...request)).json());

test("sends a client's request on like JavaScript does", async () => {
  const { city } = await arrived("");
  assert.ok(city);
  const on = { by: "Blood", city, pathname: "/" };
  assert.deepEqual(await arrived("", "/", post("hello")), { ...on, method: "POST", body: "hello" });
  assert.deepEqual(await arrived("follow", "/redirect"), {
    ...on,
    pathname: "/arrived",
    method: "GET",
    body: "",
  });
  assert.equal((await arrived("with cf")).city, "Atlantis");
  // The client gets the redirect, and decides whether to go there.
  const moved = await sendOn("", "/redirect");
  assert.deepEqual(
    [moved.status, moved.headers.get("location"), await moved.text()],
    [307, "/arrived", "go there"],
  );
  await assert.rejects(
    sendOn("error", "/redirect"),
    /TypeError: the answer is a redirect to \/arrived/,
  );
  assert.equal((await sendOn("error")).status, 200);
});

test("sends the body of a GET request on, which only a client can make", async () => {
  const { url } = await worker.listen();
  const request = http.request(new URL("/on?to=/search", url).href, {
    method: "GET",
    headers: { "content-length": "5" },
  });
  request.end("query");
  const [response] = await once(request, "response");
  const { method, body } = /** @type {any} */ (await json(response));
  assert.deepEqual([method, body], ["GET", "query"]);
});

test("sends requests of its own", async () => {
  const own = { method: "GET", by: null, city: null, body: "" };
  assert.deepEqual(await arrived("own", "/redirect"), { ...own, pathname: "/arrived" });
  assert.equal((await sendOn("own, manual", "/redirect")).status, 307);
  // Nothing goes past a layer that only has `fetch`.
  assert.equal((await arrived("own, signed")).by, "a layer");
  const redirected = "TypeError: the answer is a redirect to /arrived";
  for (const how of ["at once", "started"]) {
    const refused = await (await sendOn(how, "/redirect")).text();
    assert.equal(refused, [redirected, redirected, redirected].join("\n"), how);
    const answers = (await (await sendOn(how, "/", post("the client's"))).text()).split("\n");
    assert.deepEqual(
      answers.map((answer) => JSON.parse(answer.replace(/^200 /, "")).body),
      ["the client's", "", "a new one"],
      how,
    );
  }
});

test("fails for every request when there is nobody to send them to", async () => {
  const { text } = await get("/nobody");
  assert.match(text, /^(Result\.Err [^\n]*NOBODY[^\n]*\n?){3}$/);
});

test("gives up on what takes too long, the response and its body", async () => {
  const late = "TimeoutError: The operation was aborted due to timeout";
  const started = performance.now();
  await Promise.all([
    assert.rejects(sendOn("own, limited", "/slow"), new RegExp(late)),
    assert.rejects(sendOn("own, limited", "/endless"), new RegExp(late)),
    assert.rejects(sendOn("own, limited", "/parts"), new RegExp(late)),
    // Also when another response needs the place of the body before anybody reads it.
    assert.rejects(get("/expired"), new RegExp(late)),
    // The slowest of several doesn't take the bodies of the others along. Their time begins when they are all there.
    // The bodies of many are read ahead, and what there is of one by then must not pass for all of it.
    ...[1, 8].map(async (many) => {
      const response = await sendOn("several, limited", `/slow,${"/parts,".repeat(many)}/endless`);
      const whole = Array(many).fill("one two");
      assert.equal(await response.text(), [late, ...whole, `its body: ${late}`].join("\n"));
    }),
  ]);
  assert.ok(performance.now() - started < 4000);
});

test("doesn't take what it has read ahead of a body that broke off for all of it", async () => {
  await assert.rejects(get("/broken-body"), /the server is gone/);
});

test("gets more responses while it holds on to others", async () => {
  const response = await worker.getWorker().fetch("/held");
  assert.equal(await response.text(), "19 ".repeat(100_000));
});

test("ends the bodies that the events of a Durable Object leave behind", async () => {
  // Otherwise there would be no room for the responses of the next event.
  for (let i = 0; i < 3; i++) assert.equal((await get("/left")).text, "8 bodies");
});

test("gives one body to two readers", async () => {
  const body = "to a client and to KV ".repeat(10_000);
  assert.equal((await get("/twice", post(body))).text, body);
  const { NOTES } = /** @type {any} */ (await worker.getWorker().getEnv());
  assert.equal(await NOTES.get("teed"), body);
});

test("streams a response while it is being written", async () => {
  const response = await worker.fetch("/lines");
  const started = performance.now();
  /** @type {[string, number][]} */
  const chunks = [];
  const decoder = new TextDecoder();
  for await (const chunk of /** @type {any} */ (response.body)) {
    chunks.push([decoder.decode(chunk), performance.now() - started]);
  }
  assert.equal(chunks.map(([text]) => text).join(""), "line 0\nline 1\nline 2\nline 3\nline 4\n");
  assert.ok(chunks.length >= 4, `came in ${chunks.length} chunks`);
  assert.ok(chunks[1][1] < 200, `the second chunk took ${chunks[1][1]} ms`);
});

test("streams with a length only when that is known", async () => {
  // Wrangler compresses a response for a client that accepts it, and drops the length.
  const headers = { "accept-encoding": "identity" };
  const sized = await get("/sized", { headers });
  assert.deepEqual([sized.text, sized.headers.get("content-length")], ["12345", "5"]);
  const unsized = await get("/unsized", { headers });
  assert.deepEqual([unsized.text, unsized.headers.get("content-length")], ["12345", null]);
  for (const length of [4, 6]) {
    // It breaks off, for which Wrangler has a page when the client got nothing yet.
    const { status } = await get(`/sized?length=${length}`, { headers }).catch(() => ({
      status: 500,
    }));
    assert.equal(status, 500);
  }
});

test("streams from a stream, and breaks off when the handler fails", async () => {
  assert.equal((await get("/upper", post("shout"))).text, "SHOUT");
  await assert.rejects(get("/breaks-off"));
  await assert.rejects(get("/traps-on-the-way"));
  assert.equal((await get("/")).status, 200);
});

test("finds nothing more in a body that it has read to the end", async () => {
  assert.equal((await get("/again", post("x".repeat(10_000)))).text, "10000, then 0");
});

test("reads what JavaScript made, in the Worker and in an object", async () => {
  for (const place of ["/made", "/made-in-object"]) {
    const gap = (await get(`${place}?as=gap`, post(""))).text;
    assert.match(gap, /^one, then .*TypeError: expected text or bytes, not null/, place);
    // workerd has no pipe from one `IdentityTransformStream` to another.
    for (const how of ["whole", "half"])
      assert.equal(
        (await get(`${place}?as=${how}`, post("through a pipe"))).text,
        "through a pipe",
      );
  }
});

test("goes on after it answered", async () => {
  const value = crypto.randomUUID();
  const started = performance.now();
  assert.equal((await get(`/early?value=${value}`)).text, "early");
  assert.ok(performance.now() - started < 190, "the answer didn't wait for the handler");
  assert.notEqual((await get("/late")).text, value);
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal((await get("/late")).text, value);
});

test("throws what went wrong after it answered, so that it is among the exceptions", async () => {
  assert.equal((await get("/sorry")).text, "fine");
  const failure =
    /^BloodError: the response was already sent, and now there is another one with status 404: no such note/;
  await eventually(() => assert.ok(worker.getLogs().some(({ message }) => failure.test(message))));
});

test("logs lines as they are, and what has fields as an object", async () => {
  assert.equal((await get("/log")).status, 204);
  const logs = await eventually(async () => {
    // A tail Worker gets JSON, which is also what Cloudflare keeps.
    const heard = /** @type {any[]} */ (
      await (await worker.getWorker("listener").fetch("/")).json()
    );
    const logs = heard.find((lines) => String(lines[0]) === "info,plain");
    assert.ok(logs);
    return logs;
  });
  const numbers = {
    count: 3,
    large: "9223372036854775807",
    larger: "18446744073709551615",
    half: 0.5,
  };
  const payment = { message: "card declined", target: true };
  assert.deepEqual(logs, [
    ["info", ["plain"]],
    ["warn", [{ message: "with numbers", fields: numbers }]],
    ["error", [{ message: "with a target", target: "shop.payments", fields: payment }]],
    ["error", ["to stderr"]],
    ["log", ["to stdout"]],
  ]);
});

test("logs nothing when all went well", async () => {
  worker.clearLogs();
  for (const path of ["/", "/lines", "/sized", "/early?value=x"]) await get(path);
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.deepEqual(worker.getLogs(), []);
});

test("leaves the body out where there can't be one", async () => {
  for (const path of ["/no-content", "/empty-text"]) {
    const { status, text } = await get(path);
    assert.deepEqual([status, text], [204, ""]);
  }
});

test("backs the clock, random bytes and the environment of the standard library", async () => {
  assert.equal((await get("/platform")).text, 'true 100000 hi {"size":3} -');
});

test("knows secrets, also those of the account's store, and the databases behind Hyperdrive", async () => {
  const { API_KEY } = /** @type {any} */ (await worker.getWorker().getEnv());
  await assert.rejects(worker.getWorker().fetch("/secret"), /Secret "api-key" not found/);
  // This is what `wrangler secrets-store secret create` does.
  await (await API_KEY["SecretsStoreSecret::admin_api"]()).create("Sésame");
  assert.equal((await get("/secret")).text, "Sésame");
  // A Worker's own secret arrives like a variable that is text.
  assert.equal((await get("/secret?binding=GREETING")).text, "hi");
  for (const name of ["MISSING", "LIMITS"]) {
    await assert.rejects(
      worker.getWorker().fetch(`/secret?binding=${name}`),
      new RegExp(`there is no secret called ${name}: `),
    );
  }
  assert.match((await get("/database")).text, /^postgres:\/\/ada:l@.+:5432\/shop/);
  const wrong = worker.getWorker().fetch("/database?binding=NOTES");
  await assert.rejects(wrong, /TypeError: the binding NOTES isn't one for Hyperdrive/);
});

test("reaches the rest of JavaScript", async () => {
  assert.equal(
    new Uint8Array(await (await worker.fetch("/text")).arrayBuffer()).length,
    3 + "as it is, with the mark in front".length,
  );
  assert.equal(
    (await get("/js")).text,
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad Value.Number { 0: 1.0 } " +
      "ReferenceError: the Worker's configuration has neither a binding nor an export called MISSING",
  );
});

test("knows the same object again, and lets go of it when nobody needs it", async () => {
  assert.match(
    (await get("/references")).text,
    /^true false true TypeError: reference \d+ is gone/,
  );
});

test("carries whatever JSON can hold from JavaScript to Blood and back", async () => {
  const nested = (/** @type {number} */ depth) => "[".repeat(depth) + "]".repeat(depth);
  const values = [
    { ["__proto__"]: { "": [1.5e300, -1, null, true, ""] } },
    "\0\u2028é😀".repeat(50_000),
    Array(20_000).fill({ a: [] }),
  ];
  for (const text of [...values.map((value) => JSON.stringify(value)), nested(64)]) {
    assert.ok((await get("/through", post(text))).text === text, text.slice(0, 80));
  }
  assert.equal((await get("/through", post('"\\ud800"'))).text, '"\ufffd"');
  await assert.rejects(
    worker.getWorker().fetch("/through", post(nested(65))),
    /nests more than 64 levels deep/,
  );
});

test("doesn't round integers on their way through JavaScript", async () => {
  assert.equal(
    (await get("/big-numbers")).text,
    "true Value.List { 0: [Value.Number { 0: 5.0 }, Value.Number { 0: 9007199254740991.0 }, " +
      "Value.BigInt { 0: 9007199254740993 }, Value.BigInt { 0: -9223372036854775808 }, Value.Number { 0: 1e18 }] }",
  );
});

test("knows what Cloudflare does about the client", async () => {
  assert.match(
    (await get("/place")).text,
    /^\{"country":("[A-Z]{2}"|null),"city":("[^"]+"|null)\}$/,
  );
});

test("handles many requests at once, each on its own", async () => {
  const answers = await Promise.all(
    Array.from({ length: 60 }, async (_, i) => {
      const [lines, echo] = await Promise.all([
        get("/lines"),
        get("/echo", post(`${i}`.repeat(1000))),
      ]);
      return lines.text.length === 35 && echo.text === `${i}`.repeat(1000);
    }),
  );
  assert.deepEqual(new Set(answers), new Set([true]));
});
