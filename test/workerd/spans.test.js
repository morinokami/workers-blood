import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import { test } from "vite-plus/test";
import { eventually, startWorker } from "./harness.js";

const server = await startWorker("test/fixtures/spans");

/**
 * Asks the traces that Wrangler keeps for its Local Explorer, which `cf dev` shows too.
 * @param {string} sql
 * @param {string[]} params
 * @returns {Promise<any[][]>}
 */
async function query(sql, ...params) {
  const response = await server.fetch("/cdn-cgi/local/explorer/api/local/observability/query", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sql, params }),
  });
  assert.equal(response.status, 200);
  return /** @type {any} */ (await response.json()).result.rows;
}

/** The trace of the request to a path. */
const TRACE = `SELECT trace_id FROM spans WHERE json_extract(attributes, '$."url.path"') = ? AND parent_id IS NULL`;

/** The spans of that trace in the order in which they began, each with the one that it is in. @param {string} path */
async function spansOf(path) {
  const rows = await query(
    `SELECT s.name, parent.name FROM spans s
     LEFT JOIN spans parent ON parent.trace_id = s.trace_id AND parent.span_id = s.parent_id
     WHERE s.trace_id = (${TRACE}) AND s.parent_id IS NOT NULL
     ORDER BY json_extract(s.attributes, '$."cloudflare.invocation.sequence.number"')`,
    path,
  );
  return rows.map(([name, parent]) => `${name} in ${parent}`);
}

/** The messages in the log, each with the span that it belongs to. @param {string} path */
async function logsOf(path) {
  const rows = await query(
    `SELECT logs.message, spans.name FROM logs JOIN spans USING (trace_id, span_id)
     WHERE trace_id = (${TRACE}) AND spans.parent_id IS NOT NULL ORDER BY seq`,
    path,
  );
  return rows.map(([message, name]) => `${JSON.parse(message)} in ${name}`);
}

/** @param {string} path @param {string} name */
async function spanOf(path, name) {
  const [[outcome, attributes]] = await query(
    `SELECT outcome, json(attributes) FROM spans WHERE trace_id = (${TRACE}) AND name = ?`,
    path,
    name,
  );
  const own = Object.entries(JSON.parse(attributes)).filter(
    ([key]) => !key.startsWith("cloudflare."),
  );
  return { outcome, attributes: Object.fromEntries(own) };
}

test("puts what happens in a span under it", async () => {
  assert.equal(await (await server.fetch("/order")).text(), "5");
  // Wrangler hears of the spans after the event is over.
  await eventually(async () =>
    assert.deepEqual(await spansOf("/order"), [
      "order in GET",
      "kv_put in order",
      "count in order",
      "kv_get in count",
      "kv_delete in GET",
    ]),
  );
  assert.deepEqual(await spanOf("/order", "order"), {
    outcome: "ok",
    attributes: { tea: "green", cups: 2, price: 2.5, hot: true },
  });
  await eventually(async () =>
    assert.deepEqual(await logsOf("/order"), ["counting in count", "counted in order"]),
  );
});

test("lets spans overlap, and name their parent", async () => {
  assert.equal((await server.fetch("/overlap")).status, 204);
  await eventually(async () =>
    assert.deepEqual(await spansOf("/overlap"), [
      "first in GET",
      "second in first",
      "third in first",
      "kv_get in second",
    ]),
  );
  assert.deepEqual((await spanOf("/overlap", "first")).attributes, { result: "sold" });
  assert.deepEqual((await spanOf("/overlap", "third")).attributes, { target: "shop" });
  await eventually(async () =>
    assert.deepEqual(await logsOf("/overlap"), ["about the first in first"]),
  );
});

test("marks the span in which something failed", async () => {
  assert.equal((await server.fetch("/fails")).status, 409);
  await assert.rejects(server.fetch("/traps"), /BloodTrap: bounds_check/);
  await eventually(async () => assert.equal((await spanOf("/fails", "sell")).outcome, "error"));
  await eventually(async () => assert.equal((await spanOf("/traps", "trap")).outcome, "error"));
});

test("puts requests that are on their way at once under the same span", async () => {
  const shop = http.createServer((_, response) => void response.end("open"));
  await once(shop.listen(0, "127.0.0.1"), "listening");
  const { port } = /** @type {import("node:net").AddressInfo} */ (shop.address());
  try {
    assert.equal(await (await server.fetch(`/ask?url=http://127.0.0.1:${port}/`)).text(), "2");
  } finally {
    shop.close();
  }
  await eventually(async () =>
    assert.deepEqual(await spansOf("/ask"), ["ask in GET", "fetch in ask", "fetch in ask"]),
  );
});

test("has spans in a Durable Object, and calls it from one", async () => {
  assert.equal((await server.fetch("/object")).status, 204);
  await eventually(async () => {
    assert.ok((await spansOf("/object")).includes("durable_object_subrequest in walk"));
    assert.ok((await logsOf("/object")).includes("welcome in visit"));
  });
});

test("tells which trace it is", async () => {
  const context = await (await server.fetch("/context")).text();
  const [, traceId, spanId] = context.split("-");
  await eventually(async () =>
    assert.deepEqual(
      await query("SELECT name FROM spans WHERE trace_id = ? AND span_id = ?", traceId, spanId),
      [["find me"]],
    ),
  );
});
