import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { afterEach, test, vi } from "vite-plus/test";
import { html } from "../../src/runtime/bindings/html.js";
import { FetchEvent } from "../../src/runtime/events/fetch.js";

/** A rewriter that finds nothing in a page. */
class HTMLRewriter {
  #end = () => {};

  on() {}

  /** @param {{ end: () => void }} handlers */
  onDocument({ end }) {
    this.#end = end;
  }

  /** @param {Response} page */
  transform({ body }) {
    return new Response(body?.pipeThrough(new TransformStream({ flush: () => this.#end() })));
  }
}

afterEach(() => vi.unstubAllGlobals());

/** A request. @param {RequestInit} [init] */
const eventOf = (init) =>
  new FetchEvent({ owner: "", env: {}, ctx: {} }, new Request("https://example.com/", init));

/** @param {any} page */
function rewrite(page, Rewriter = HTMLRewriter) {
  vi.stubGlobal("HTMLRewriter", Rewriter);
  const event = eventOf();
  const [turns] = html.rewrite(event, 200, [], page, ["p"]);
  return { event, turns, wrapUp: vi.spyOn(event, "wrapUp") };
}

test("counts the time after the answer from the end of the page", async () => {
  const { event, turns, wrapUp } = rewrite(new Response("<p>").body);
  const response = await event.response;
  assert.equal(wrapUp.mock.calls.length, 0);
  assert.equal(await response.text(), "<p>");
  assert.equal(await turns.next(), false);
  assert.equal(wrapUp.mock.calls.length, 1);
});

test("keeps what has arrived of a page that breaks off, up to a limit", async () => {
  // How many pieces of a size can wait.
  for (const [length, limit] of [
    [4096, 31],
    [1, 511],
  ]) {
    /** @type {any} */
    let source;
    const body = new ReadableStream({
      type: "bytes",
      start: (controller) => void (source = controller),
      pull: (controller) => controller.enqueue(new Uint8Array(length)),
    });
    // An object in R2 has a stream that fills a buffer.
    const { event } = rewrite({ body, httpMetadata: {} });
    const response = await event.response;
    await setImmediate();
    source.error(new Error("the time is over"));
    let size = 0;
    await assert.rejects(async () => {
      for await (const piece of /** @type {any} */ (response.body)) size += piece.length;
    }, /the time is over/);
    // The rewriter has a few more by then.
    const count = size / length;
    assert.ok(count >= limit && count < limit + 9, `${count} pieces instead of ${limit}`);
  }
});

test("gives the rewriter no more than 16 KiB at a time", async () => {
  let length = 1;
  const body = new ReadableStream({
    type: "bytes",
    pull(controller) {
      controller.enqueue(new Uint8Array(length));
      length = 20_000;
    },
  });
  /** @type {[any, number[]][]} */
  const pages = [
    [new Uint8Array(20_000), [16_384, 3_616]],
    [eventOf({ method: "POST", body: new Uint8Array(20_000) }), [16_384, 3_616]],
    // A small piece at the beginning doesn't make the others small.
    [{ body, httpMetadata: {} }, [1, 16_384, 3_616]],
  ];
  for (const [page, expected] of pages) {
    const { event } = rewrite(page);
    /** @type {number[]} */
    const sizes = [];
    for await (const piece of /** @type {any} */ ((await event.response).body))
      if (sizes.push(piece.length) === expected.length) break;
    assert.deepEqual(sizes, expected);
  }
});

test("doesn't ask JavaScript for more of a page than the rewriter takes", async () => {
  let asked = 0;
  const { event } = rewrite(
    new ReadableStream({
      type: "bytes",
      pull(controller) {
        asked++;
        controller.enqueue(new Uint8Array(1));
      },
    }),
  );
  await event.response;
  await setImmediate();
  assert.ok(asked < 5, `asked for ${asked} pieces`);
  event.end();
});

test("lets go of a page that the rewriter doesn't take", async () => {
  /** @type {unknown[]} */
  const reasons = [];
  const page = new ReadableStream({ cancel: (why) => void reasons.push(why) });
  const { event, turns } = rewrite(
    page,
    class extends HTMLRewriter {
      /** @returns {Response} */
      transform() {
        throw new TypeError("Unknown character encoding");
      }
    },
  );
  await assert.rejects(turns.next(), /Unknown character encoding/);
  assert.equal(event.answered, false);
  // The handler can still use it for something else.
  assert.equal(page.locked, false);
  event.end();
  assert.equal(reasons.length, 1);
});

test("lets go of a page when the handler ends while there is nothing more of it", async () => {
  /** @type {unknown[]} */
  const reasons = [];
  const { event, turns } = rewrite(new ReadableStream({ cancel: (why) => void reasons.push(why) }));
  const text = (await event.response).text();
  event.end();
  const over = /^Error: the handler ended before the response did/;
  // Without this, the client would take what it has for all of the page.
  await assert.rejects(text, over);
  await assert.rejects(turns.next(), over);
  assert.match(String(reasons), over);
});
