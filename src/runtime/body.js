// Bodies: what a request, a response or a stored object carries.

import { bytesOf } from "./codec.js";
import { Event } from "./event.js";

/**
 * A body that Blood holds a reference to: a stream, or anything that has one, such as a request, a
 * response or an R2 object.
 * @typedef {{ body: ReadableStream<Uint8Array> | null, arrayBuffer(): Promise<ArrayBuffer>, webSocket?: WebSocket | null }} HasBody
 * @typedef {ReadableStream<Uint8Array> | HasBody | (HasBody & { request: Request }) | WatchedBody} BodySource
 *
 * One from `read-ahead.js`, which has to know what the program does with it.
 * @typedef {HasBody & {
 *   getReader(): BodyReader,
 *   tee(): BodySource[],
 *   cancel(): Promise<void>,
 * }} WatchedBody
 *
 * @typedef {ReturnType<typeof readerOf>} BodyReader
 */

/**
 * How many bytes of a body Blood takes at a time at first, and at most. Whenever so many were there, the next piece can
 * have four times as many. With a large buffer from the start, a small body would take longer.
 */
const FIRST_PIECE = 4 * 1024;
const LARGEST_PIECE = 64 * 1024;

/** All the memory of a Worker. Cloudflare ends one that takes more, and with it the other events that it handles. */
const MEMORY = 128 * 1024 * 1024;

/** What a reader takes from a stream piece by piece. */
export class Pieces {
  #reader;
  /** How large the next piece can be. */
  #size = FIRST_PIECE;
  /** The buffer for it, if there is one. @type {Uint8Array | undefined} */
  #space;

  /** @param {BodyReader} reader */
  constructor(reader) {
    this.#reader = reader;
  }

  /**
   * The next piece, or null at the end. The one after it can have the same buffer, so Blood has to have a copy by then.
   * @returns {Promise<Uint8Array | null>}
   */
  async next() {
    if (!(this.#reader instanceof ReadableStreamBYOBReader)) {
      const { done, value } = await this.#reader.read();
      // A stream of JavaScript can have anything in it, also `null`, which Blood would take for the end.
      return done ? null : bytesOf(value);
    }
    // Reading takes the buffer away. It only comes back with a piece, and a program can read on after the end, or after a
    // failure.
    const space = this.#space ?? new Uint8Array(this.#size);
    const { length } = space;
    this.#space = undefined;
    const { done, value } = await this.#reader.read(space);
    if (done) return null;
    if (value.length === length && length < LARGEST_PIECE) this.#size = length * 4;
    else this.#space = new Uint8Array(value.buffer);
    return value;
  }

  /** @param {unknown} [reason] */
  cancel(reason) {
    return this.#reader.cancel(reason);
  }

  /** Leaves the rest of the stream to somebody else. */
  release() {
    this.#reader.releaseLock();
  }
}

/** The bodies that Blood has begun to take. @type {WeakMap<object, Pieces>} */
const begun = new WeakMap();

/** How the bodies are compressed that `tee` made of compressed ones. @type {WeakMap<object, string>} */
const encodings = new WeakMap();

/** Streams of Cloudflare that don't show where they are from, such as half of a body. @type {WeakSet<object>} */
export const known = new WeakSet();

/** @param {BodySource} source */
export function streamOf(source) {
  return source instanceof ReadableStream ? source : source.body;
}

/** What to read piece by piece, to split or to cancel. @param {BodySource} source */
const readableOf = (source) => ("getReader" in source ? source : source.body);

/**
 * Whether a body comes from Cloudflare: that of a request, of an object in R2, a `WatchedBody` of a response, or a response
 * that JavaScript fetched. Others can be from JavaScript that the program called, with a stream that counts on its
 * `autoAllocateChunkSize`. A reader that brings a buffer of its own overrides that.
 * @param {BodySource} source
 */
export const isFromCloudflare = (source) =>
  source instanceof Event ||
  "httpMetadata" in source ||
  ("getReader" in source && !(source instanceof ReadableStream)) ||
  // One that JavaScript makes has no URL.
  (source instanceof Response && source.url !== "");

/**
 * A reader that fills what it is given takes half the time, but not every stream that JavaScript made has one. The other
 * kind brings its own.
 * @param {ReadableStream<Uint8Array>} stream
 */
export function readerOf(stream) {
  try {
    return stream.getReader({ mode: "byob" });
  } catch {
    return stream.getReader();
  }
}

/**
 * How the bytes of a body are compressed, if they are. Then a response has to send them as they are, or workerd
 * compresses them once more because of the `content-encoding`. Only R2 objects say this about themselves.
 * @param {any} body
 * @returns {string | undefined}
 */
export function encodingOf(body) {
  return encodings.get(body) ?? (body?.httpMetadata?.contentEncoding || undefined);
}

/**
 * Everything that is left of a stream. Of a body that broke off, a `Response` would take what `tee` has kept as if that
 * were all. A pipe wouldn't, but workerd has none from one `IdentityTransformStream` to another.
 * @param {BodyReader} reader
 */
export async function readAll(reader) {
  const pieces = new Pieces(reader);
  const kept = [];
  let size = 0;
  try {
    for (let piece; (piece = await pieces.next());) {
      size += piece.length;
      if (size > MEMORY)
        throw new RangeError(
          "a body of more than 128 MB is too large for a Worker: take it piece by piece, with each_chunk",
        );
      // The next one can have the same memory. Of a `Buffer`, `slice` would make no copy.
      kept.push(new Uint8Array(piece));
    }
  } catch (error) {
    pieces.cancel(error).catch(() => {});
    throw error;
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const piece of kept) {
    all.set(piece, at);
    at += piece.length;
  }
  return all.buffer;
}

/** `Streams.Live` in `pkg/workers/streams.blood` calls these. */
export const stream = {
  of: streamOf,

  /** @param {BodySource} source */
  read(source) {
    if (!(source instanceof ReadableStream)) return source.arrayBuffer();
    return readAll(known.has(source) ? readerOf(source) : source.getReader());
  },

  /** @param {BodySource} source */
  async next(source) {
    let pieces = begun.get(source);
    if (!pieces) {
      const readable = readableOf(source);
      if (!readable) return null;
      const reader =
        readable instanceof ReadableStream && isFromCloudflare(source)
          ? readerOf(readable)
          : readable.getReader();
      pieces = new Pieces(reader);
      begun.set(source, pieces);
    }
    return pieces.next();
  },

  /** @param {BodySource} source */
  tee(source) {
    const halves = readableOf(source)?.tee() ?? [source, source];
    const encoding = encodingOf(source);
    const isKnown = isFromCloudflare(source) || known.has(source);
    for (const half of halves) {
      if (encoding) encodings.set(half, encoding);
      if (isKnown) known.add(half);
    }
    return halves;
  },

  /** @param {BodySource} source */
  cancel(source) {
    return (begun.get(source) ?? readableOf(source))?.cancel();
  },
};
