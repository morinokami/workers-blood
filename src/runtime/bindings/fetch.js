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
    // This throws when an ID is wrong, and then nobody would end the limit.
    const fetcher = fetcherOf(target);
    const limit = new Limit(event, timeout);
    const response = await sendInTime(event, fetcher, limit, { cf, redirect }, request);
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
    const limits = requests.map(() => new Limit(event, timeout));
    const ahead = new ReadAhead(event, limits);
    const results = await Promise.allSettled(
      requests.map(async (request, i) => {
        const response = await sendInTime(event, fetcher, limits[i], { cf, redirect }, request);
        limits[i].stop();
        ahead.add(response, limits[i]);
        return response;
      }),
    );
    ahead.stop();
    return results.flatMap((result, i) => {
      if (result.status === "rejected") return [false, ...describeError(result.reason)];
      const response = result.value;
      limits[i].release();
      // The program gets the bodies only now, when the slowest server has answered.
      if (!response.webSocket) limits[i].start();
      return [true, ...describeResponse(response, ahead.bodyOf(response))];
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
 * Returns the response. The limit goes on for its body.
 * @param {Event} event
 * @param {Fetcher} fetcher
 * @param {Limit} limit
 * @param {Options} options
 * @param {RequestParts} request
 */
async function sendInTime(event, fetcher, limit, options, request) {
  try {
    return await send(event, fetcher, { ...options, signal: limit.signal }, request);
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
 * How many responses can be open without anybody reading them. On 2026-12-30, Cloudflare allowed eight at a time, but its
 * documentation only grants six connections.
 */
const MOST_OPEN = 6;

/** How many bytes one call reads ahead at most: half of the memory that a Worker has. */
const MOST_AHEAD = 64 * 1024 * 1024;

/** How many bytes of a body come before it has to make room for others that need it more. */
const STEP = 64 * 1024;

/** After how many seconds without a single byte a response that is missing counts as held back. */
const PATIENCE = 30;

/**
 * A body that somebody can read ahead.
 * @typedef {object} Body
 * @property {ReadableStreamDefaultReader<Uint8Array> | ReadableStreamBYOBReader | undefined} reader
 * @property {number} read how many bytes are there
 * @property {number} lacks how many are still to come, or Infinity when the server didn't say
 * @property {(() => void) | undefined} goOn has it read another step, if it waits for that
 * @property {number} lately how many bytes came in the current second
 * @property {boolean} isSlow whether not even a step came in the last one, although it didn't wait
 */

/**
 * Reads bodies into memory while the program can't, because it still waits for other responses. An event can only have so
 * many responses open from servers on Cloudflare's network, and every further request waits. A response is open until all
 * of its body is there, and the rest of a large body doesn't come before somebody reads the beginning. So the program would
 * wait for the other responses, and they for the program.
 *
 * Only a whole body lets another response in, and the beginnings of many would soon fill the memory. So the less is left of
 * that, the fewer of them go on.
 */
class ReadAhead {
  #event;
  /** The limits of the responses that are still to come, and of requests that failed. */
  #missing;
  /** How many responses are there whose body hasn't ended. */
  #open = 0;
  #left = MOST_AHEAD;
  /** @type {Set<Body>} */
  #bodies = new Set();
  /** What to read instead of a response whose body somebody has begun. @type {Map<Response, ReadableStream>} */
  #begun = new Map();
  /** For how many seconds nothing has come. */
  #silence = 0;
  #stopWatching = () => {};

  /**
   * @param {Event} event
   * @param {Limit[]} limits of all requests
   */
  constructor(event, limits) {
    this.#event = event;
    this.#missing = new Set(limits);
    if (limits.length > MOST_OPEN) this.#watch();
  }

  /**
   * Takes a response as soon as it is there.
   * @param {Response} response
   * @param {Limit} limit
   */
  add(response, limit) {
    this.#silence = 0;
    this.#missing.delete(limit);
    const { body, webSocket } = response;
    if (body || webSocket) this.#open += 1;
    if (body) void this.#read(response, body);
    else this.#share();
  }

  /** What is left of the bodies comes when the program reads it. */
  stop() {
    this.#stopWatching();
    for (const { reader } of this.#bodies) reader?.cancel().catch(() => {});
    this.#bodies.clear();
  }

  /**
   * Returns what still has all of the body.
   * @param {Response} response
   */
  bodyOf(response) {
    return this.#begun.get(response) ?? response;
  }

  /**
   * @param {Response} response
   * @param {ReadableStream<Uint8Array>} stream
   */
  async #read(response, stream) {
    const lacks = sizeOf(response);
    /** @type {Body} */
    const body = { reader: undefined, read: 0, lacks, goOn: undefined, lately: 0, isSlow: false };
    this.#bodies.add(body);
    await this.#roomFor(body);
    // It can be too late by now, and the program has the response.
    if (!this.#bodies.has(body)) return;
    const [whole, copy] = stream.tee();
    this.#begun.set(response, whole);
    const reader = (body.reader = readerOf(copy));
    try {
      while (await this.#readStep(body, reader)) await this.#roomFor(body);
    } catch {
      // The other half fails too, and there the program finds out.
    }
    if (!this.#bodies.delete(body)) return;
    this.#silence = 0;
    this.#open -= 1;
    this.#share();
  }

  /**
   * Returns when the body can go on.
   * @param {Body} body
   * @returns {Promise<void>}
   */
  #roomFor(body) {
    return new Promise((resolve) => {
      body.goOn = resolve;
      this.#share();
    });
  }

  /**
   * Returns whether there may be more.
   * @param {Body} body
   * @param {ReturnType<typeof readerOf>} reader
   */
  async #readStep(body, reader) {
    // `tee` gives no more than this at a time.
    /** @type {Uint8Array} */
    let space = new Uint8Array(16_384);
    for (let step = 0; step < STEP;) {
      const { done, value } = await reader.read(space);
      if (done) return false;
      space = new Uint8Array(value.buffer);
      step += value.length;
      body.read += value.length;
      body.lacks -= value.length;
      // Another Worker can send more than it says.
      if (body.lacks < 0) body.lacks = Infinity;
      body.lately += value.length;
      this.#silence = 0;
      this.#left -= value.length;
    }
    return true;
  }

  /**
   * Shares out what is left. Bodies whose size is known go on if there is room for all of them, the smallest first. Of the
   * others, the one that has the most goes on for as long as it can, the next one while more is left than all of these
   * have, the third while twice as much is, and so on.
   */
  #share() {
    // Before that, nobody has to wait, and a smaller one may come.
    if (this.#open < MOST_OPEN || this.#missing.size === 0) return;
    const bodies = [...this.#bodies].sort(
      (a, b) => Number(a.isSlow) - Number(b.isSlow) || a.lacks - b.lacks || b.read - a.read,
    );
    let begun = 0;
    for (const { lacks, read } of bodies) if (lacks === Infinity) begun += read;
    let left = this.#left;
    let rank = 0;
    for (const body of bodies) {
      if (body.lacks < Infinity) {
        if (body.lacks > left) continue;
        left -= body.lacks;
      } else if (begun * rank++ >= left) continue;
      body.goOn?.();
      body.goOn = undefined;
    }
  }

  /** Looks once a second for what keeps the others waiting. */
  #watch() {
    this.#stopWatching = this.#event.after(1000, () => {
      this.#watch();
      for (const body of this.#bodies) {
        body.isSlow = !body.goOn && body.lately < STEP;
        body.lately = 0;
      }
      this.#share();
      this.#silence += 1;
      if (this.#silence < PATIENCE || this.#open < MOST_OPEN) return;
      const problem = new Error(
        `nothing came for ${PATIENCE} seconds, probably because Cloudflare holds this response back while ${this.#open} ` +
          "others are open, whose bodies don't end or don't fit into 64 MB: send fewer requests at once",
      );
      for (const limit of this.#missing) limit.giveUp(problem);
    });
  }
}

/**
 * How many bytes the body of a response has, or Infinity when the server doesn't say. Of a compressed body, it says how
 * many there are before somebody decompresses it.
 * @param {Response} response
 */
function sizeOf({ headers }) {
  return (!headers.has("content-encoding") && Number(headers.get("content-length"))) || Infinity;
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
