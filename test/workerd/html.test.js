import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import { buffer } from "node:stream/consumers";
import { test } from "vite-plus/test";
import { brotliCompressSync, gunzipSync, gzipSync } from "node:zlib";
import { eventually, putToSleep, startWorker } from "./harness.js";

const server = await startWorker("test/fixtures/html", "pages.jsonc");

/**
 * @param {string} path
 * @param {{ method?: string, headers?: Record<string, string>, body?: string }} [init]
 */
const get = (path, init) => server.getWorker("html").fetch(path, init);

/**
 * What becomes of a page.
 * @param {string} path
 * @param {string} page
 */
const rewrite = async (path, page) => (await get(path, { method: "POST", body: page })).text();

/**
 * How many paragraphs the handler saw, and what it failed with. It waits for this question, so a client that has to
 * wait for the handler never gets to ask.
 * @param {string} key
 */
async function outcome(key) {
  const { SEEN } = /** @type {any} */ (await server.getWorker("html").getEnv());
  await SEEN.put(`asked for ${key}`, "yes");
  return eventually(async () => {
    const note = await SEEN.get(key);
    assert.ok(note, `the handler left no note called ${key}`);
    return note;
  });
}

/** All of "slow", with the numbers that the handler gives. */
const slow = [1, 2, 3, 4, 5].map((n) => `<p n="${n}">${n}</p>`).join("");

/** The first ones of "many", with their numbers. @param {number} count */
const paragraphs = (count) =>
  Array.from({ length: count }, (_, i) => `<p n="${i + 1}">x</p>`).join("");

test("edits elements, with text or with HTML", async () => {
  const edited = {
    "<before>x</before>": "&lt;&amp;&gt;<hr><before>x</before>",
    "<after>x</after>": "<after>x</after><hr>&lt;&amp;&gt;",
    "<prepend>x</prepend>": "<prepend><hr>&lt;&amp;&gt;x</prepend>",
    "<append>x</append>": "<append>x&lt;&amp;&gt;<hr></append>",
    "<set-text>x</set-text>": "<set-text>&lt;&amp;&gt;</set-text>",
    "<set-html>x</set-html>": "<set-html><hr></set-html>",
    "<replace-text>x</replace-text>": "&lt;&amp;&gt;",
    "<replace-html>x</replace-html>": "<hr>",
    "<remove>x</remove>": "",
    "<unwrap title=y>x<i>y</i></unwrap>": "x<i>y</i>",
    "<rename>x</rename>": "<h2>x</h2>",
    '<a class=x CLASS=y title="">x</a>': '<a title="&quot;><script>">x</a>',
    // The ones that were put in above stay as they are.
    "<hr>": '<hr title="&quot;><script>">',
  };
  for (const [page, result] of Object.entries(edited))
    assert.equal(await rewrite("/edit", page), result);
});

test("shows an element the way the page and the selectors before have it", async () => {
  const link = '<A Href="?a=1&amp;b=2">x</A>';
  assert.equal(
    await rewrite("/show", `${link}<area href="/"><b>x</b>`),
    "[a: a, href ?a=1&amp;b=2, seen by none][[href]: a, href ?a=1&amp;b=2, seen by a]" +
      `${link.replace(">x", ' seen="[href]">x')}[[href]: area, href /, seen by none]<area href="/" seen="[href]"><b>x</b>`,
  );
});

test("takes the next end tag around an element for one that is missing", async () => {
  assert.equal(
    await rewrite("/edit", "<ul><append>x<i>y</i></ul>z"),
    "<ul><append>x<i>y</i>&lt;&amp;&gt;<hr></ul>z",
  );
  assert.equal(await rewrite("/edit", "<ul><remove>x<i>y</i></ul>z"), "<ul>z");
  assert.equal(await rewrite("/edit", "<append>x"), "<append>x");
  assert.equal(await rewrite("/edit", "<after>x"), "<after>x");
});

test("shows the elements in a removed one too", async () => {
  assert.equal(
    await (await get("/pages/nested?at=1&do=remove&key=nested")).text(),
    '<p n="3">3</p>',
  );
  assert.equal(await outcome("nested"), "3");
});

test("passes a page on while it arrives", async () => {
  const { body } = await get("/pages/slow");
  assert.ok(body);
  let page = "";
  let started = 0;
  for await (const piece of body) {
    started ||= performance.now();
    page += Buffer.from(piece);
  }
  assert.equal(page, slow);
  // The page itself takes half a second.
  assert.ok(performance.now() - started > 300);
});

test("has the page wait for a handler that waits", async () => {
  const started = performance.now();
  const page = await (await get("/pages/three?at=2&do=wait")).text();
  assert.equal(page, '<P n="1">1</P><p n="2">2</p><p n="3">3</p>');
  assert.ok(performance.now() - started > 290);
  // More of this one arrives in the meantime.
  assert.equal(await (await get("/pages/slow?at=1&do=wait")).text(), slow);
});

test("keeps the status, the headers and the encoding of a page", async () => {
  const response = await get("/pages/length");
  assert.deepEqual([response.status, response.headers.get("etag")], [203, '"1"']);
  assert.deepEqual(
    [response.headers.get("content-length"), await response.text()],
    [null, '<p n="1">x</p>'],
  );
  assert.equal(response.headers.get("x-late"), null);

  assert.equal(await (await get("/pages/zipped")).text(), '<p n="1">x</p>');
  assert.equal(
    Buffer.from(await (await get("/pages/latin")).arrayBuffer()).toString("latin1"),
    '<p n="1">\xe9',
  );
});

test("changes a page that is compressed in R2, and compresses it again", async () => {
  const { FILES } = /** @type {any} */ (await server.getWorker("html").getEnv());
  const store = (
    /** @type {string} */ key,
    /** @type {Uint8Array} */ page,
    /** @type {string} */ contentEncoding,
  ) => FILES.put(key, page, { httpMetadata: { contentType: "text/html", contentEncoding } });
  await store("gzip", gzipSync("<p>x</p>"), "gzip");
  await store("brotli", brotliCompressSync("<p>x</p>"), "br");
  const { url } = await server.listen();
  for (const path of ["/files/gzip", "/files/gzip?half"]) {
    const [response] = await once(
      http.get(new URL(path, url).href, { headers: { "accept-encoding": "gzip" } }),
      "response",
    );
    assert.deepEqual([response.statusCode, response.headers["content-encoding"]], [200, "gzip"]);
    assert.equal(gunzipSync(await buffer(response)).toString(), '<p n="1">x</p>');
  }
  await assert.rejects(
    get("/files/brotli"),
    /TypeError: only a page that is stored as it is or with gzip .* has "br"/,
  );
});

test("takes a page that JavaScript made", async () => {
  for (const place of ["/pages", "/object"]) {
    for (const how of ["string", "rewriter", "pieces"])
      assert.equal(
        await (await get(`${place}/page?made=${how}`)).text(),
        '<p n="1">1</p><p n="2">2</p>',
      );
    assert.equal(await (await get(`${place}/page?made=reused&at=1&do=wait`)).text(), slow);
  }
});

test("keeps what has arrived of a page when its time runs out", async () => {
  const pages = ["/pages", "/object"].flatMap((place) =>
    // The Worker fetches it itself, or JavaScript does that for it.
    ["limited", "made=fetched"].map(async (page) =>
      (await get(`${place}/many?${page}&at=2&do=outlast`)).text(),
    ),
  );
  for (const page of await Promise.all(pages)) assert.equal(page, paragraphs(3000));
});

test("reads any body as HTML", async () => {
  assert.equal(await (await get("/pages/script")).text(), '"<p n="1">"');
});

test("sends no page where there is none", async () => {
  const unchanged = await get("/pages/unchanged");
  assert.deepEqual(
    [unchanged.status, unchanged.headers.get("etag"), unchanged.body],
    [304, '"1"', null],
  );
  const head = await get("/pages/length?key=head", { method: "HEAD" });
  assert.deepEqual(
    [head.status, head.headers.get("content-length"), await head.text()],
    [203, null, ""],
  );
  assert.equal(await outcome("head"), "0");

  const { webSocket } = await get("/pages/socket", { headers: { upgrade: "websocket" } });
  assert.ok(webSocket);
  webSocket.accept();
  const answer = new Promise((resolve) =>
    webSocket.addEventListener("message", ({ data }) => resolve(data)),
  );
  webSocket.send("hello");
  assert.equal(await answer, "you said hello");
});

test("breaks the response off when something goes wrong", async () => {
  const breaksOff = (/** @type {string} */ path) =>
    assert.rejects(async () => (await get(path)).text(), path);
  const wrongs = {
    "/pages/slow?at=1&do=fail": "1, then I don't like number 1",
    "/pages/slow?at=2&do=fail": "2, then I don't like number 2",
    "/pages/three?at=3&do=nonsense":
      "3, then TypeError: Parser error: ` ` character is forbidden in the attribute name",
    // The page does that while the handler is busy, but the handler still gets the element in front of it.
    "/pages/broken?at=1&do=wait": "2, then the page broke off",
  };
  for (const [path, note] of Object.entries(wrongs)) {
    await breaksOff(`${path}&key=${encodeURIComponent(note)}`);
    assert.equal(await outcome(note), note);
  }
  await breaksOff("/pages/slow?at=2&do=trap");
  // The client doesn't get the paragraphs that the handler never saw.
  for (const path of ["/pages/many?at=4&do=trap", "/object/many?at=4&do=trap"]) {
    let page = "";
    const { body } = await get(path);
    await assert.rejects(async () => {
      for await (const chunk of /** @type {any} */ (body)) page += new TextDecoder().decode(chunk);
    });
    assert.doesNotMatch(page, /<p>/);
  }
});

test("sends what it has of a page before the handler fails", async () => {
  for (const place of ["/pages", "/object"]) {
    let page = "";
    const { body } = await get(`${place}/many?at=20&do=fail-late`);
    await assert.rejects(async () => {
      for await (const chunk of /** @type {any} */ (body)) page += new TextDecoder().decode(chunk);
    });
    // The handler is done with 19 of them. The last one mostly gets lost in workerd, but not always.
    if (page !== paragraphs(19)) assert.equal(page, paragraphs(18));
  }
});

test("fails before the answer when a selector is wrong, or the encoding of the page is unknown", async () => {
  assert.equal(
    await rewrite("/select", "a["),
    "TypeError: Parser error: Unexpected end of selector.",
  );
  assert.equal(await rewrite("/select", "p"), "<p>");
  const note = "TypeError: Parser error: Unknown character encoding has been provided.";
  assert.equal(await (await get("/careful/unknown")).text(), note);
  // This one answers with the page as it is.
  const page = paragraphs(3000);
  assert.equal(await rewrite("/refused", page), page);
  assert.equal(await (await get("/careful/length")).text(), '<p n="1">x</p>');
});

/** Asks for a page and leaves in the middle of it. @param {string} path */
const leave = async (path) => (await server.getWorker("pages").fetch(`/leave${path}`)).text();

test("tells the handler that the client is gone", async () => {
  assert.equal(await leave("/pages/slow?key=gone"), "left");
  assert.match(await outcome("gone"), /^[1-4], then Network connection lost\.$/);
  // This client leaves while the handler is busy with an element, and with an earlier one still on the way.
  assert.equal(await leave("/pages/many?at=3&do=wait&unread&key=busy"), "left");
  assert.equal(await outcome("busy"), "3, then Network connection lost.");
});

test("lets go of the page when a Durable Object traps or its client leaves", async () => {
  await assert.rejects(async () => (await get("/object/slow?at=2&do=trap")).text());
  assert.equal(await leave("/object/slow?left"), "left");
  for (const page of ["/object/slow?at=2&do=trap", "/object/slow?left"]) {
    const gone = `${page} any more`;
    await eventually(() =>
      assert.ok(
        server.getLogs().some(({ message }) => message.endsWith(gone)),
        gone,
      ),
    );
  }
});

test("leaves nothing behind in a Durable Object that has answered already, or traps", async () => {
  assert.equal(await (await get("/object/endless?sent&key=sent")).text(), "sent");
  assert.match(await outcome("sent"), /^0, then .*the response was already sent/);
  await putToSleep(server.getWorker("html"), "OBJECTS", "one");

  // Nothing more comes from this page that would show the rewriter that nobody takes it any more.
  await assert.rejects(async () => (await get("/object/quiet?at=1&do=trap")).text());
  await putToSleep(server.getWorker("html"), "OBJECTS", "one");
});

test("takes a page with thousands of elements", async () => {
  assert.equal(await (await get("/pages/many")).text(), paragraphs(3000));
});
