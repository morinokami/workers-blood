import assert from "node:assert/strict";
import { beforeEach, test } from "vite-plus/test";
import { gzipSync } from "node:zlib";
import { eventually, startWorker } from "./harness.js";

const worker = await startWorker("test/fixtures/r2");

/** @returns {Promise<{ FILES: R2Bucket, OTHER: R2Bucket, NOTES: KVNamespace }>} */
const env = async () => /** @type {any} */ (await worker.getWorker().getEnv());

beforeEach(async () => {
  const { FILES, OTHER } = await env();
  for (const bucket of [FILES, OTHER]) {
    await bucket.delete((await bucket.list()).objects.map(({ key }) => key));
  }
});

/**
 * @param {string} path
 * @param {any} [init]
 */
async function send(path, init) {
  const response = await worker.fetch(path, init);
  return {
    status: response.status,
    headers: Object.fromEntries(response.headers),
    text: await response.text(),
  };
}

/** Like `send`, but rejects with what the Worker fails with. @type {typeof send} */
async function run(path, init) {
  const response = await worker.getWorker().fetch(path, init);
  return {
    status: response.status,
    headers: Object.fromEntries(response.headers),
    text: await response.text(),
  };
}

/** @param {BodyInit} body */
const put = (body) => ({ method: "PUT", body });

/**
 * A body that doesn't say how long it is. Cloudflare's network takes it all the same: on 2026-12-31 it did so at a
 * `workers.dev` address, with up to 20 MB.
 * @param {string} text
 */
const chunked = (text) => ({ ...put(new Blob([text]).stream()), duplex: "half" });

// This comes first, because the count is only right when no other instance is idle.
test("keeps large bodies out of the program's memory", async () => {
  const block = crypto.getRandomValues(new Uint8Array(65_536));
  const large = new Uint8Array(20_000_000).map((_, i) => block[i % 65_536]);
  assert.equal((await send("/files/large", put(large))).status, 201);
  for (const [range, status, start] of /** @type {const} */ ([
    ["", 200, 0],
    ["bytes=9-", 206, 9],
  ])) {
    const response = await worker.fetch("/files/large", { headers: { range } });
    assert.equal(response.status, status);
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), large.subarray(start));
  }
  assert.equal((await send("/files/missing")).status, 404);
  assert.equal((await run("/instances")).text, "1");
  // Without this, the test could be one that never fails: there are 5 MiB in memory here.
  await run("/contract/uploads");
  assert.equal((await send("/files/missing")).status, 404);
  assert.equal((await run("/instances")).text, "2");
});

for (const name of ["stores", "ranges", "limits", "conditions", "lists", "uploads", "responds"]) {
  test(`does what the memory layer does: ${name}`, async () => {
    assert.equal((await run(`/contract/${name}`)).text, "done");
  });
}

test("needs the length of a body", async () => {
  assert.equal((await send("/files/empty", { method: "PUT" })).status, 201);
  assert.deepEqual(
    [(await send("/files/empty")).status, (await send("/files/empty")).text],
    [200, ""],
  );

  const { status, text } = await send("/files/chunked", chunked("of unknown length"));
  assert.deepEqual(
    [status, text],
    [411, "the request has to say how long it is, in a content-length header\n"],
  );
  assert.equal((await send("/files/chunked")).status, 404);

  assert.equal((await run("/tee", put("both"))).text, "done");
  assert.equal((await send("/files/one")).text, "both");
  assert.equal((await send("/files/other")).text, "both");
  await assert.rejects(
    run("/tee", chunked("both")),
    /R2 has to know the length of a body beforehand: read it into/,
  );
});

test("keeps a copy of what it answers with", async () => {
  const file = "x".repeat(1_000_000);
  await send("/files/file", put(file));
  assert.equal((await send("/mirror")).text, file);
  await eventually(async () => assert.equal((await send("/files/copy")).text, file));
});

test("takes a body from KV", async () => {
  const { NOTES } = await env();
  await NOTES.put("note", "from KV");
  assert.equal((await run("/from-kv")).text, "done");
  assert.equal((await send("/files/from-kv")).text, "from KV");
});

test("says which binding is missing", async () => {
  await assert.rejects(
    run("/missing"),
    /the Worker's configuration has neither a binding nor an export called MISSING/,
  );
});

test("deletes more objects than R2 takes at once", async () => {
  const { FILES } = await env();
  await Promise.all(["a", "b"].map((key) => FILES.put(key, "")));
  assert.equal((await run("/delete-all")).text, "done");
  assert.deepEqual((await FILES.list()).objects, []);
});

test("takes the parts of an upload in requests of their own", async () => {
  const { text: id } = await run("/uploads/film.mp4", { method: "POST" });
  const url = `/uploads/film.mp4?uploadId=${encodeURIComponent(id)}`;
  const parts = ["a".repeat(5 * 1024 * 1024), "b".repeat(5 * 1024 * 1024), "the end"];
  const answers = await Promise.all(
    parts.map((part, i) => run(`${url}&partNumber=${i + 1}`, put(part))),
  );
  assert.equal((await run(`${url}&partNumber=1`, chunked("of unknown length"))).status, 411);
  assert.equal((await send("/files/film.mp4")).status, 404);
  assert.deepEqual(
    answers.map(({ text }) => JSON.parse(text).partNumber),
    [1, 2, 3],
  );

  const complete = {
    method: "POST",
    body: `[${answers
      .map(({ text }) => text)
      .reverse()
      .join(",")}]`,
  };
  assert.equal((await run(url, complete)).text, "film.mp4 has 10485767 bytes");
  const film = await send("/files/film.mp4");
  assert.equal(film.headers["content-type"], "video/mp4");
  assert.ok(film.text === parts.join(""));
  await assert.rejects(
    run(url, complete),
    /The specified multipart upload does not exist\. \(10024\)/,
  );
});

test("answers GET and HEAD with an object", async () => {
  const { FILES } = await env();
  const { httpEtag, uploaded } = await FILES.put("a.txt", "0123456789", {
    httpMetadata: {
      contentType: "text/plain",
      contentLanguage: "en",
      contentDisposition: "inline",
      cacheControl: "max-age=60",
      cacheExpiry: new Date("2030-01-01T00:00:00.500Z"),
    },
    customMetadata: { secret: "x" },
  });
  const caching = {
    "accept-ranges": "bytes",
    "cache-control": "max-age=60",
    etag: httpEtag,
    expires: "Tue, 01 Jan 2030 00:00:00 GMT",
    "last-modified": uploaded.toUTCString(),
  };
  const all = {
    ...caching,
    "content-disposition": "inline",
    "content-language": "en",
    "content-length": "10",
    "content-type": "text/plain",
  };
  const part = { ...all, "content-length": "3", "content-range": "bytes 7-9/10" };
  const none = { "content-length": "0" };
  /** @type {[string, Record<string, string>, number, string, Record<string, string>][]} */
  const requests = [
    ["GET", {}, 200, "0123456789", all],
    ["HEAD", {}, 200, "", all],
    ["GET", { range: "bytes=-3" }, 206, "789", part],
    ["HEAD", { range: "bytes=-3" }, 200, "", all],
    ["GET", { range: "bytes=10-" }, 416, "", { ...none, "content-range": "bytes */10" }],
    ["GET", { "if-none-match": httpEtag }, 304, "", caching],
    ["HEAD", { "if-none-match": httpEtag }, 304, "", caching],
    ["GET", { "if-match": '"x"' }, 412, "", none],
    ["POST", {}, 405, "", { ...none, allow: "GET, HEAD" }],
  ];
  for (const [method, headers, status, text, expected] of requests) {
    // Wrangler compresses a response for a client that accepts it, and drops the length.
    const answer = await send("/files/a.txt", {
      method,
      headers: { "accept-encoding": "identity", ...headers },
    });
    assert.deepEqual(answer, { status, text, headers: expected });
  }
});

test("doesn't compress an object that is compressed already", async () => {
  const { FILES } = await env();
  const text = "again and again, ".repeat(100);
  const { size } = await FILES.put("a.gz", gzipSync(text), {
    httpMetadata: { contentEncoding: "gzip" },
  });
  for (const encoding of ["gzip", "identity"]) {
    for (const path of ["/files/a.gz", "/copy", "/files/copy.gz", "/passed-on"]) {
      assert.equal((await send(path, { headers: { "accept-encoding": encoding } })).text, text);
    }
  }
  const { headers } = await send("/files/a.gz", {
    method: "HEAD",
    headers: { "accept-encoding": "gzip" },
  });
  assert.deepEqual(
    [headers["content-encoding"], headers["content-length"]],
    ["gzip", String(size)],
  );
});
