import { encodingOf, streamOf } from "../body.js";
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
    // Breaks the page off. Cloudflare does that itself when a request is over, but not in a Durable Object.
    const over = event.ctx.storage ? new AbortController() : undefined;
    const turns = new Turns(async (callback) => {
      const rewriter = new HTMLRewriter();
      for (const selector of selectors)
        rewriter.on(selector, { element: (element) => callback(selector, element) });
      // This fails when the encoding of the page is unknown, and then the handler can still answer with something else.
      const page = rewriter.transform(makeResponse(status, headers, pageOf(body, over?.signal)));
      // There is no page in the answer to a HEAD request, for example, or in one that brings a WebSocket.
      if (!page.body) return event.respond(status, headers, body);
      const writer = event.stream(status, headers);
      try {
        // With the page itself as the answer, nothing would say that the client is gone.
        for await (const chunk of page.body) await writer.write(chunk);
        await writer.close();
      } catch (error) {
        await writer.abort(error).catch(() => {});
        throw error;
      }
    });
    // A Durable Object would stay in memory for as long as an element waits for its turn, or the rewriter for more of
    // the page. The client doesn't get what comes from here on, because the answer has broken off by now.
    event.atEnd(() => {
      over?.abort();
      turns.end();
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
 * @param {AbortSignal} [signal] breaks it off
 */
function pageOf(body, signal) {
  if (!body || body instanceof Uint8Array) return body;
  const encoding = encodingOf(body);
  // There is no `DecompressionStream` for Brotli, and nothing in workerd that would compress with "deflate" again.
  if (encoding && encoding !== "gzip") {
    throw new TypeError(
      `only a page that is stored as it is or with gzip can be changed, and this one has "${encoding}"`,
    );
  }
  // A pipe that does nothing would still take time.
  if (!encoding && !signal) return body;
  const through = encoding ? new DecompressionStream("gzip") : new IdentityTransformStream();
  return streamOf(body)?.pipeThrough(through, { signal }) ?? body;
}
