import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { stream } from "../../src/runtime/body.js";

/** Bytes that tell where they were. @param {number} length */
const bytesOf = (length) => Uint8Array.from({ length }, (_, i) => (i * 7) % 251);

/** What looks like an object from R2. @param {ReadableStream<Uint8Array>} body */
const stored = (body) => /** @type {R2ObjectBody} */ ({ body, httpMetadata: {} });

/** What looks like a response that JavaScript fetched. @param {ReadableStream<Uint8Array>} body */
const fetched = (body) =>
  Object.defineProperty(new Response(body), "url", { value: "https://example.com/" });

/**
 * Reads a body the way Blood does, which copies each piece before it asks for the next one.
 * @param {ReadableStream<Uint8Array> | R2ObjectBody | Response} body
 */
async function piecesOf(body) {
  const pieces = [];
  for (let piece; (piece = await stream.next(body));) pieces.push(piece.slice());
  return pieces;
}

/** @param {Uint8Array[]} pieces */
const joined = (pieces) => new Uint8Array(Buffer.concat(pieces));

/** A stream that JavaScript made. @param {any[]} pieces */
const streamWith = (...pieces) =>
  new ReadableStream({
    start(controller) {
      for (const piece of pieces) controller.enqueue(piece);
      controller.close();
    },
  });

test("takes larger and larger pieces of a body while so much is there", async () => {
  const bytes = bytesOf(200_000);
  for (const from of [stored, fetched]) {
    let at = 0;
    const body = new ReadableStream({
      type: "bytes",
      pull(controller) {
        const { view } = /** @type {ReadableStreamBYOBRequest} */ (controller.byobRequest);
        const space = /** @type {Uint8Array} */ (view);
        const { length } = bytes.subarray(at, at + space.length);
        space.set(bytes.subarray(at, at + length));
        at += length;
        if (length === 0) controller.close();
        controller.byobRequest?.respond(length);
      },
    });
    const pieces = await piecesOf(from(body));
    assert.deepEqual(
      pieces.map(({ length }) => length),
      [4096, 16_384, 65_536, 65_536, 48_448],
    );
    assert.deepEqual(joined(pieces), bytes);
  }
});

test("hands on what is there, without waiting for more", async () => {
  /** @type {ReadableByteStreamController | undefined} */
  let controller;
  const body = stored(new ReadableStream({ type: "bytes", start: (it) => void (controller = it) }));
  for (const length of [3, 4096, 1, 20_000]) {
    const bytes = bytesOf(length);
    controller?.enqueue(bytes.slice());
    const pieces = [];
    for (let left = length; left > 0; left -= pieces[pieces.length - 1].length)
      pieces.push(/** @type {Uint8Array} */ (await stream.next(body)).slice());
    assert.deepEqual(joined(pieces), bytes);
  }
});

test("leaves the size of the pieces to a stream of JavaScript", async () => {
  const sizes = [1, 100_000, 4096, 4096];
  const body = new ReadableStream({
    start(controller) {
      for (const size of sizes) controller.enqueue(bytesOf(size));
      controller.close();
    },
  });
  assert.deepEqual(await piecesOf(body), sizes.map(bytesOf));

  const make = () => {
    let left = 3;
    return new ReadableStream({
      type: "bytes",
      autoAllocateChunkSize: 10_000,
      pull(controller) {
        if (left-- === 0) controller.close();
        // It doesn't look how much room there is.
        else controller.byobRequest?.view?.set(bytesOf(10_000));
        controller.byobRequest?.respond(left < 0 ? 0 : 10_000);
      },
    });
  };
  for (const bytes of [make(), new Response(make())])
    assert.deepEqual(await piecesOf(bytes), Array(3).fill(bytesOf(10_000)));
});

test("fails when a stream has something else than text and bytes in it", async () => {
  /** @type {[any, string][]} */
  const others = [
    [null, "null"],
    [undefined, "undefined"],
    [7, "a number"],
    [["text"], "a Array"],
  ];
  for (const [other, name] of others) {
    const error = { name: "TypeError", message: `expected text or bytes, not ${name}` };
    const body = streamWith("one", other, "two");
    assert.deepEqual(await stream.next(body), new TextEncoder().encode("one"));
    await assert.rejects(stream.next(body), error);
  }
});

test("gives up on a body that it has begun", async () => {
  /** @type {unknown} */
  let reason;
  const body = stored(
    new ReadableStream({
      type: "bytes",
      start: (controller) => controller.enqueue(bytesOf(10)),
      cancel: () => void (reason = "nobody wants it"),
    }),
  );
  assert.equal((await stream.next(body))?.length, 10);
  await stream.cancel(body);
  assert.equal(reason, "nobody wants it");
  for (let i = 0; i < 2; i++) assert.equal(await stream.next(body), null);
});

test("finds nothing more behind the end of a body, and the same failure behind a failure", async () => {
  for (const type of /** @type {any[]} */ ([undefined, "bytes"])) {
    /** @type {any} */
    let controller;
    const make = () => stored(new ReadableStream({ type, start: (it) => void (controller = it) }));
    const complete = make();
    controller.enqueue(bytesOf(10));
    controller.close();
    assert.deepEqual(await piecesOf(complete), [bytesOf(10)]);
    for (let i = 0; i < 2; i++) assert.equal(await stream.next(complete), null);

    const broken = make();
    const waiting = stream.next(broken);
    controller.error(new Error("it broke off"));
    await assert.rejects(waiting, /^Error: it broke off$/);
    for (let i = 0; i < 2; i++) await assert.rejects(stream.next(broken), /^Error: it broke off$/);
  }
});
