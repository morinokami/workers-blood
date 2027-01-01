import { encodingOf, isFromCloudflare, readerOf, streamOf } from "../body.js";
import { asBytes } from "../codec.js";
import { makeResponse } from "../events/fetch.js";
import { Turns } from "../turns.js";

/** `rewrite_html` in `pkg/workers/html.blood` calls these. */
export const html = {
  /**
   * Answers the request with a page, and returns the turns that its elements take with Blood.
   * @param {import("../event.js").Event} event
   * @param {number} status
   * @param {string[]} headers
   * @param {Uint8Array | import("../body.js").BodySource | null} body
   * @param {string[]} selectors
   */
  rewrite(event, status, headers, body, selectors) {
    // The rewriter begins to read right away, and complains in the log when nobody takes the page.
    event.expectUnanswered(status);
    /** Breaks the page off. @type {(reason: Error) => void} */
    let breakOff = () => {};
    const turns = new Turns(async (callback) => {
      const { body: page } = makeResponse(status, headers, pageOf(body));
      // There is no page in the answer to a HEAD request, for example, or in one that brings a WebSocket.
      if (!body || !page) return event.respond(status, headers, body);
      const rewriter = new HTMLRewriter();
      for (const selector of selectors)
        rewriter.on(selector, { element: (element) => callback(selector, element) });
      const end = new Promise((resolve) => rewriter.onDocument({ end: resolve }));
      // What is no object is text that JavaScript handed over, and the stream is workerd's own then, as with bytes.
      const isKnown =
        typeof body !== "object" || body instanceof Uint8Array || isFromCloudflare(body);
      const watched = watch(page, isKnown);
      breakOff = watched.breakOff;
      // This fails when the encoding of the page is unknown, and then the handler can still answer with something else.
      const rewritten = rewriter.transform(makeResponse(status, headers, watched.page));
      // workerd sends this by itself, in a third of the time that it would take to pass on each piece here.
      event.answer(status, headers, rewritten.body);
      try {
        await Promise.race([end, watched.failure]);
      } finally {
        event.wrapUp();
      }
    });
    // A Durable Object would stay in memory for as long as an element waits for its turn, or the rewriter for more of
    // the page. The client doesn't get that element any more, because the handler may never have changed it.
    event.atEnd(() => {
      const reason = new Error("the handler ended before the response did");
      breakOff(reason);
      turns.end(reason);
    });
    return [turns];
  },

  /**
   * The next element: the selector that found it, the name of its tag, how many attributes it has, and the name and
   * the value of each. Null after the last element.
   * @param {Turns} turns
   */
  async next(turns) {
    if (!(await turns.next())) return null;
    const [selector, element] = turns.args;
    const attributes = [...element.attributes];
    return [selector, element.tagName, attributes.length, ...attributes.flat()];
  },

  /**
   * Changes the element whose turn it is, and lets the page go on.
   * @param {Turns} turns
   * @param {string} tagName
   * @param {[method: string, ...args: unknown[]][]} changes
   */
  change(turns, tagName, ...changes) {
    const [, element] = turns.args;
    // Setting it would also change how the page spells the name.
    if (tagName !== element.tagName) element.tagName = tagName;
    for (const [method, ...args] of changes) element[method](...args);
    turns.reply();
  },
};

/**
 * A page that is compressed in R2 as it was before. On the way to the client, workerd compresses it again.
 * @param {Uint8Array | import("../body.js").BodySource | null} body
 */
function pageOf(body) {
  if (!body || body instanceof Uint8Array) return body;
  const encoding = encodingOf(body);
  // There is no `DecompressionStream` for Brotli, and nothing in workerd that would compress with "deflate" again.
  if (encoding && encoding !== "gzip") {
    throw new TypeError(
      `only a page that is stored as it is or with gzip can be changed, and this one has "${encoding}"`,
    );
  }
  return encoding ? (streamOf(body)?.pipeThrough(new DecompressionStream("gzip")) ?? body) : body;
}

/**
 * How many bytes of a page to read ahead at a time, at most. While the handler is busy with an element, what is in front of
 * that in the same piece doesn't go out yet.
 */
const PIECE = 16 * 1024;

/** How many can wait for the rewriter. The last piece can go beyond that. */
const AHEAD = 128 * 1024;

/** What a piece takes up, about. @param {Uint8Array} piece */
const sizeOf = (piece) => 256 + piece.length;

/**
 * Reads a page before the rewriter asks for it, and returns what gives one piece after the other, and null at the end.
 * While the handler is busy, the time limit of the request for the page can run out, and that shouldn't take away what
 * has arrived. So an error comes behind all of it.
 * @param {ReadableStreamBYOBReader} reader
 */
function readAhead(reader) {
  /** @type {Promise<Uint8Array | null>[]} */
  const pieces = [];
  let size = 0;
  let isReading = false;
  let space = new Uint8Array(PIECE);
  const read = async () => {
    const { done, value } = await reader.read(space);
    if (done) return null;
    // The next piece comes in the same buffer.
    space = new Uint8Array(value.buffer);
    return value.slice();
  };
  const readOn = async () => {
    if (isReading) return;
    isReading = true;
    try {
      while (size < AHEAD) {
        const next = read();
        pieces.push(next);
        const piece = await next;
        // Nothing comes behind the end, so this doesn't begin again.
        if (!piece) return;
        size += sizeOf(piece);
      }
      isReading = false;
    } catch {
      // Whoever takes this piece gets the error.
    }
  };
  void readOn();
  return async () => {
    const piece = await /** @type {Promise<Uint8Array | null>} */ (pieces.shift());
    if (piece) size -= sizeOf(piece);
    void readOn();
    return piece;
  };
}

/**
 * Takes one piece after the other from a page that JavaScript may have made, and null at the end. That can use the same
 * memory for every piece, or work on each for a while, so nobody asks for the next one before the rewriter needs it.
 * @param {ReadableStreamDefaultReader<any>} reader
 * @returns {() => Promise<Uint8Array | string | null>}
 */
const takeFrom = (reader) => async () => {
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return null;
    // workerd leaves out anything else, such as null. But from here, it would take that for the end of the page.
    if (typeof value === "string" || asBytes(value)) return value;
  }
};

/**
 * A page for the rewriter that shows what becomes of it. The rewriter asks for more when it is done with all that it has,
 * and cancels the rest when the handler fails, or when the client is gone.
 * @param {ReadableStream<any>} original
 * @param {boolean} isKnown whether it comes from Cloudflare or from Blood
 */
function watch(original, isKnown) {
  /** @type {import("../body.js").BodyReader | undefined} */
  let reader;
  /** @type {() => Promise<Uint8Array | string | null>} */
  let next = () => {
    // Not any earlier, because the handler can still use the page for something else when the rewriter refuses it.
    reader = isKnown ? readerOf(original) : original.getReader();
    next = reader instanceof ReadableStreamBYOBReader ? readAhead(reader) : takeFrom(reader);
    return next();
  };
  const { promise: failure, reject } = Promise.withResolvers();
  // Nobody is listening yet when the rewriter doesn't even begin.
  failure.catch(() => {});
  let isBroken = false;
  /** @param {unknown} reason */
  const breakOff = (reason) => {
    isBroken = true;
    reject(reason);
    (reader ?? original).cancel(reason).catch(() => {});
  };
  const page = new ReadableStream(
    {
      async pull(controller) {
        try {
          const piece = await next();
          // Fails with the reason. Without that, this would look like the end of the page.
          if (isBroken) await failure;
          if (piece === null) controller.close();
          else controller.enqueue(piece);
        } catch (error) {
          breakOff(error);
          throw error;
        }
      },
      cancel: breakOff,
    },
    // Otherwise, an error could get to the handler in front of elements that are still to come.
    { highWaterMark: 0 },
  );
  return { page, failure, breakOff };
}
