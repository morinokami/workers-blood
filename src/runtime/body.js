// Bodies: what a request, a response or a stored object carries.

/**
 * A body that Blood holds a reference to: a stream, or anything that has one, such as a request, a
 * response or an R2 object.
 * @typedef {{ body: ReadableStream<Uint8Array> | null, arrayBuffer(): Promise<ArrayBuffer>, webSocket?: WebSocket | null }} HasBody
 * @typedef {ReadableStream<Uint8Array> | HasBody | (HasBody & { request: Request }) | WatchedBody} BodySource
 *
 * One from `read-ahead.js`, which has to know what the program does with it.
 * @typedef {HasBody & {
 *   getReader(): ReadableStreamDefaultReader<Uint8Array>,
 *   tee(): BodySource[],
 *   cancel(): Promise<void>,
 * }} WatchedBody
 */

/** Readers of the bodies Blood takes piece by piece. @type {WeakMap<object, ReadableStreamDefaultReader<Uint8Array>>} */
const readers = new WeakMap();

/** How the bodies are compressed that `tee` made of compressed ones. @type {WeakMap<object, string>} */
const encodings = new WeakMap();

/** @param {BodySource} source */
export function streamOf(source) {
  return source instanceof ReadableStream ? source : source.body;
}

/** What to read piece by piece, to split or to cancel. @param {BodySource} source */
const readableOf = (source) => ("getReader" in source ? source : source.body);

/**
 * How the bytes of a body are compressed, if they are. Then a response has to send them as they are, or workerd
 * compresses them once more because of the `content-encoding`. Only R2 objects say this about themselves.
 * @param {any} body
 * @returns {string | undefined}
 */
export function encodingOf(body) {
  return encodings.get(body) ?? (body?.httpMetadata?.contentEncoding || undefined);
}

/** `Streams.Live` in `pkg/workers/streams.blood` calls these. */
export const stream = {
  of: streamOf,

  /** @param {BodySource} source */
  read(source) {
    if (!(source instanceof ReadableStream)) return source.arrayBuffer();
    // Of a body that broke off, workerd returns what `tee` has kept as if that were all. Through a pipe, it fails instead.
    return new Response(source.pipeThrough(new IdentityTransformStream())).arrayBuffer();
  },

  /** @param {BodySource} source */
  async next(source) {
    let reader = readers.get(source);
    if (!reader) {
      const body = readableOf(source);
      if (!body) return null;
      reader = body.getReader();
      readers.set(source, reader);
    }
    const { done, value } = await reader.read();
    return done ? null : value;
  },

  /** @param {BodySource} source */
  tee(source) {
    const halves = readableOf(source)?.tee() ?? [source, source];
    const encoding = encodingOf(source);
    if (encoding) for (const half of halves) encodings.set(half, encoding);
    return halves;
  },

  /** @param {BodySource} source */
  cancel(source) {
    return (readers.get(source) ?? readableOf(source))?.cancel();
  },
};
