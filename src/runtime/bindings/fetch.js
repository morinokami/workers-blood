import { describeError } from "../error.js";
import { describeResponse, requestOf } from "../http.js";
import { json } from "../json.js";

/**
 * Who gets a request: `workers.internal.Args.fetcher` in `pkg/workers/fetch.blood` sends either a binding, or a Durable
 * Object as its namespace, `name` or `id`, that name or ID, and where in the world it should be.
 * @typedef {Fetcher | [DurableObjectNamespace, "name" | "id", string, DurableObjectLocationHint | undefined]} Target
 *
 * Whether a client sent the request to this Worker, and what `requestOf` takes.
 * @typedef {[boolean, string, string, string[], Uint8Array | import("../body.js").BodySource | null]} RequestParts
 *
 * @typedef {import("../event.js").Event & { request?: Request }} Event
 * @typedef {"follow" | "manual" | "error"} Redirect
 * @typedef {{ cf?: RequestInitCfProperties, redirect?: Redirect }} Options
 */

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/** `Fetch.Live` in `pkg/workers/fetch.blood` calls these. */
export const fetching = {
  /**
   * @param {Event} event
   * @param {Target} target
   * @param {number | undefined} timeout
   * @param {RequestInitCfProperties | undefined} cf
   * @param {Redirect | undefined} redirect
   * @param {RequestParts} request
   */
  async send(event, target, timeout, cf, redirect, ...request) {
    const { response, limit } = await sendInTime(
      event,
      fetcherOf(target),
      timeout,
      { cf, redirect },
      request,
    );
    limit.release();
    if (response.webSocket) limit.stop();
    return describeResponse(response);
  },

  /**
   * @param {Event} event
   * @param {Target} target
   * @param {number | undefined} timeout
   * @param {RequestInitCfProperties | undefined} cf
   * @param {Redirect | undefined} redirect
   * @param {RequestParts[]} requests
   */
  async sendAll(event, target, timeout, cf, redirect, ...requests) {
    const fetcher = fetcherOf(target);
    const ahead = new ReadAhead(requests.length);
    const results = await Promise.allSettled(
      requests.map(async (request) => {
        const sent = await sendInTime(event, fetcher, timeout, { cf, redirect }, request);
        sent.limit.stop();
        return { ...sent, body: ahead.bodyOf(sent.response) };
      }),
    );
    ahead.stop();
    return results.flatMap((result) => {
      if (result.status === "rejected") return [false, ...describeError(result.reason)];
      const { response, limit, body } = result.value;
      limit.release();
      // The program gets the bodies only now, when the slowest server has answered.
      if (!response.webSocket) limit.start();
      return [true, ...describeResponse(response, body)];
    });
  },

  /**
   * @param {Target} target
   * @param {string} method
   * @param {unknown[]} args
   */
  async call(target, method, ...args) {
    const fetcher = /** @type {any} */ (fetcherOf(target));
    // Nobody knows which methods the other side has until it answers. These are the stub's own.
    if (typeof fetcher[method] !== "function")
      throw new TypeError(`${method} can't be the name of a method`);
    const result = await fetcher[method](...args);
    try {
      return json(result);
    } finally {
      // The other side may hold on to something for as long as this side does.
      result?.[Symbol.dispose]?.();
    }
  },
};

/** `Platform.Live` in `pkg/workers/platform.blood` calls this. */
export const durableObjects = {
  /** @param {DurableObjectNamespace} namespace */
  newId(namespace) {
    return namespace.newUniqueId().toString();
  },
};

/**
 * Returns the response, and the limit that goes on for its body.
 * @param {Event} event
 * @param {Fetcher} fetcher
 * @param {number | undefined} timeout
 * @param {Options} options
 * @param {RequestParts} request
 */
async function sendInTime(event, fetcher, timeout, options, request) {
  const limit = new Limit(event, timeout);
  try {
    return {
      response: await send(event, fetcher, { ...options, signal: limit.signal }, request),
      limit,
    };
  } catch (error) {
    // A handler can try again and again for hours.
    limit.stop();
    limit.release();
    throw error;
  }
}

/**
 * @param {Event} event
 * @param {Fetcher} fetcher
 * @param {Options & { signal: AbortSignal }} options
 * @param {RequestParts} request
 */
async function send(event, fetcher, { signal, cf, redirect }, [isIncoming, ...parts]) {
  if (isIncoming) {
    // JavaScript does the same when it sends on what it got.
    redirect ??= "manual";
    cf ??= /** @type {RequestInitCfProperties | undefined} */ (event.request?.cf);
  }
  // Workers know "error" only since a certain compatibility date, before which every request with it fails.
  const mode = redirect === "error" ? "manual" : redirect;
  const response = await fetcher.fetch(requestOf(...parts, { signal, cf, redirect: mode }));
  if (redirect === "error" && REDIRECTS.has(response.status)) {
    await response.body?.cancel();
    throw new TypeError(`the answer is a redirect to ${response.headers.get("location")}`);
  }
  return response;
}

/**
 * Aborts a request, or the body of its response, after `timeout` milliseconds. A WebSocket would break then too, so
 * there the time ends with the answer. A Durable Object can't sleep before the timer of an `AbortSignal.timeout` goes
 * off, even when the answer is there, so this one ends with the event. A request that still waits for its answer when
 * the event ends would keep the object awake too, and is aborted then.
 */
class Limit {
  #event;
  #timeout;
  #request = new AbortController();
  /** Lets the response go on after the event: it can be on its way to the client. */
  release;

  /**
   * @param {Event} event
   * @param {number | undefined} timeout
   */
  constructor(event, timeout) {
    this.#event = event;
    this.#timeout = timeout;
    this.release = event.atEnd(() => this.#request.abort());
    this.start();
  }

  get signal() {
    return this.#request.signal;
  }

  /** Puts the end of the time off. */
  stop() {}

  /** Gives all of the time, from now on. */
  start() {
    if (this.#timeout === undefined) return;
    this.stop = this.#event.after(this.#timeout, () =>
      this.#request.abort(
        new DOMException("The operation was aborted due to timeout", "TimeoutError"),
      ),
    );
  }
}

/**
 * How many responses can be open without anybody reading them. On 2026-12-30, Cloudflare allowed eight at a time, but its
 * documentation only grants six connections.
 */
const MOST_OPEN = 6;

/** How many bytes one call reads ahead at most: half of the memory that a Worker has. */
const MOST_AHEAD = 64 * 1024 * 1024;

/**
 * Reads bodies into memory while the program can't, because it still waits for other responses. An event can only have so
 * many responses open from servers on Cloudflare's network, and every further request waits. A response is open until all
 * of its body is there, and the rest of a large body doesn't come before somebody reads the beginning. So the program would
 * wait for the other responses, and they for the program.
 */
class ReadAhead {
  /** How many are open or still to come. One that fails stays among them, which only makes this read more. */
  #open;
  #left = MOST_AHEAD;
  /** @type {(ReadableStreamDefaultReader<Uint8Array> | ReadableStreamBYOBReader)[]} */
  #readers = [];

  /** @param {number} responses */
  constructor(responses) {
    this.#open = responses;
  }

  /**
   * Returns what has the body of a response that is there now, as if nobody had read any of it.
   * @param {Response} response
   */
  bodyOf(response) {
    const { body, webSocket } = response;
    if (!body && !webSocket) this.#close();
    if (!body || this.#open <= MOST_OPEN) return response;
    const [whole, copy] = body.tee();
    // When this fails, so does the other half, and there the program finds out.
    this.#read(copy).catch(() => this.#close());
    return whole;
  }

  /** What is left of the bodies comes when the program reads it. */
  stop() {
    this.#left = 0;
    for (const reader of this.#readers) reader.cancel().catch(() => {});
  }

  #close() {
    this.#open -= 1;
    if (this.#open === MOST_OPEN) this.stop();
  }

  /** @param {ReadableStream<Uint8Array>} stream */
  async #read(stream) {
    const reader = readerOf(stream);
    this.#readers.push(reader);
    // `tee` gives no more than this at a time.
    /** @type {Uint8Array} */
    let space = new Uint8Array(16_384);
    while (this.#left > 0) {
      const { done, value } = await reader.read(space);
      if (done) return this.#close();
      this.#left -= value.length;
      space = new Uint8Array(value.buffer);
    }
    await reader.cancel();
  }
}

/**
 * A reader that fills what it is given takes half the time, but not every stream that JavaScript made has one. The other
 * kind brings its own.
 * @param {ReadableStream<Uint8Array>} stream
 */
function readerOf(stream) {
  try {
    return stream.getReader({ mode: "byob" });
  } catch {
    return stream.getReader();
  }
}

/**
 * @param {Target} target
 * @returns {Fetcher}
 */
function fetcherOf(target) {
  if (!Array.isArray(target)) return target;
  const [namespace, by, key, locationHint] = target;
  const id = by === "id" ? namespace.idFromString(key) : namespace.idFromName(key);
  return namespace.get(id, { locationHint });
}
