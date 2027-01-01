import { describeError } from "../error.js";
import { describeResponse, requestOf } from "../http.js";
import { json } from "../json.js";
import { readAheadOf } from "../read-ahead.js";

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
    // This throws when an ID is wrong, and then nobody would end the limit.
    const fetcher = fetcherOf(target);
    const limit = new Limit(event, timeout);
    const response = await sendInTime(event, fetcher, limit, { cf, redirect }, request);
    limit.release();
    if (response.webSocket) limit.stop();
    return describeResponse(response, readAheadOf(event).add(event, fetcher, response));
  },

  /**
   * Returns the responses when the slowest server has answered.
   * @param {Event} event
   * @param {Target} target
   * @param {number | undefined} timeout
   * @param {RequestInitCfProperties | undefined} cf
   * @param {Redirect | undefined} redirect
   * @param {RequestParts[]} requests
   */
  async sendAll(event, target, timeout, cf, redirect, ...requests) {
    const fetcher = fetcherOf(target);
    const results = await Promise.allSettled(
      requests.map((request) => sendForLater(event, fetcher, timeout, { cf, redirect }, request)),
    );
    return results.flatMap((result) =>
      result.status === "rejected"
        ? [false, ...describeError(result.reason)]
        : [true, ...handOver(result.value)],
    );
  },

  /**
   * Like `send`, but the program can do something else until it takes the response, with `handOver`.
   * @param {Event} event
   * @param {Target} target
   * @param {number | undefined} timeout
   * @param {RequestInitCfProperties | undefined} cf
   * @param {Redirect | undefined} redirect
   * @param {RequestParts} request
   */
  async start(event, target, timeout, cf, redirect, ...request) {
    return sendForLater(event, fetcherOf(target), timeout, { cf, redirect }, request);
  },

  handOver,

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
 * Sends a request whose response the program gets some time after it is there, from `handOver`.
 * @param {Event} event
 * @param {Fetcher} fetcher
 * @param {number | undefined} timeout
 * @param {Options} options
 * @param {RequestParts} request
 */
async function sendForLater(event, fetcher, timeout, options, request) {
  const limit = new Limit(event, timeout);
  const response = await sendInTime(event, fetcher, limit, options, request);
  // The program can't read the body yet, and that isn't the server's fault.
  limit.stop();
  return { limit, response, body: readAheadOf(event).add(event, fetcher, response) };
}

/** From now on, the program can read the body. @param {Awaited<ReturnType<typeof sendForLater>>} sent */
function handOver({ limit, response, body }) {
  limit.release();
  if (!response.webSocket) limit.start();
  return describeResponse(response, body);
}

/**
 * Returns the response. The limit goes on for its body.
 * @param {Event} event
 * @param {Fetcher} fetcher
 * @param {Limit} limit
 * @param {Options} options
 * @param {RequestParts} request
 */
async function sendInTime(event, fetcher, limit, options, request) {
  try {
    const response = send(event, fetcher, { ...options, signal: limit.signal }, request);
    return await readAheadOf(event).waitFor(event, fetcher, response, limit);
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

  /**
   * Ends a request that would wait forever. One that has a time limit ends by itself.
   * @param {Error} problem
   */
  giveUp(problem) {
    if (this.#timeout === undefined) this.#request.abort(problem);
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
 * @param {Target} target
 * @returns {Fetcher}
 */
function fetcherOf(target) {
  if (!Array.isArray(target)) return target;
  const [namespace, by, key, locationHint] = target;
  const id = by === "id" ? namespace.idFromString(key) : namespace.idFromName(key);
  return namespace.get(id, { locationHint });
}
