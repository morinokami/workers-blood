/**
 * The spans that a program has open, for Cloudflare's traces.
 *
 * Cloudflare knows what is inside a span from the callback that `enterSpan` gets. Blood can't be called back: its
 * stack is in use. So a span is opened and ended by two calls, and every call in between is made `within` it.
 */
export class Spans {
  /** @type {Tracing | undefined} */
  #tracing;
  /** The innermost is the last. @type {{ id: string, span: Span }[]} */
  #open = [];

  /** @param {Tracing} [tracing] */
  constructor(tracing) {
    // Wrangler has this function since 4.159.0. Without it, nothing could be inside a span.
    if (tracing?.withActiveSpan) this.#tracing = tracing;
  }

  /**
   * Does `work` within the span `id`, or within the innermost one if that isn't open. What the work calls, logs and
   * opens belongs to that span then, also when it takes longer than this function.
   * @template T
   * @param {() => T} work
   * @param {string} [id]
   * @returns {T}
   */
  within(work, id) {
    // Every call comes by here, and most programs have no spans.
    const open = this.#open.length > 0 ? this.#find(id) : undefined;
    return open && this.#tracing ? this.#tracing.withActiveSpan(open.span, work) : work();
  }

  /**
   * Opens a span within the span `parent`, or within the innermost one if that isn't open.
   * @param {string} name
   * @param {Record<string, string | number | boolean>} attributes
   * @param {string} [parent]
   * @returns what identifies the span, or nothing when Cloudflare doesn't trace this event
   */
  begin(name, attributes, parent) {
    const span = this.within(() => this.#tracing?.startSpan(name), parent);
    if (!span?.isTraced) return undefined;
    span.setAttributes(attributes);
    const { traceId, spanId, traceFlags } = span.spanContext();
    const enclosing = this.#find(parent)?.id;
    this.#open.push({ id: spanId, span });
    return [traceId, spanId, traceFlags, enclosing, new Date()];
  }

  /**
   * @param {string} id
   * @param {Record<string, string | number | boolean>} attributes
   * @param {"unset" | "ok" | "error"} code
   */
  end(id, attributes, code) {
    const index = this.#open.findIndex((open) => open.id === id);
    if (index === -1) return;
    const [{ span }] = this.#open.splice(index, 1);
    span.setAttributes(attributes);
    span.setStatus({ code });
    span.end();
  }

  /** Ends what is still open. That is only so when the program trapped or was cancelled, and never got to the end. */
  endAll() {
    for (const { id } of this.#open.toReversed()) this.end(id, {}, "error");
  }

  /** The span `id`, or else the innermost one. @param {string} [id] */
  #find(id) {
    return this.#open.find((open) => open.id === id) ?? this.#open.at(-1);
  }
}
