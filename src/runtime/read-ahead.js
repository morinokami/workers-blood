// Bodies that nobody has read yet can keep other responses from coming, so this reads them ahead.

import { stream } from "./body.js";

/** @typedef {import("./event.js").Event} Event */

/**
 * How many responses Cloudflare lets an event have open at a time, as of 2026-12-30, or a Durable Object in all of its
 * events. A WebSocket is one of them for as long as it is open, and any other response until all of its body is there.
 * This only goes for servers on Cloudflare's network, but nobody can tell which are.
 */
const MOST_OPEN = 8;

/** How many it promises: its documentation only grants six connections. */
const LEAST_OPEN = 6;

/**
 * How many bytes of an event can wait in memory for its program: three quarters of what a Worker has for all events. On
 * 2026-12-30, Cloudflare ended one with 200 MB of them, and none with 160 MB.
 */
const MOST_AHEAD = 96 * 1024 * 1024;

/**
 * How many of all events together, until a request has waited for a second. Before that, it can well be that nothing
 * holds it back. Many servers have no such limit, and a program can hold on to large bodies of theirs without any memory.
 */
const MOST_AT_ONCE = 32 * 1024 * 1024;

/** How many there are. An event that Cloudflare ends can leave some behind, which only has others wait that second. */
let keptByAll = 0;

/** How many bytes of a body come before it has to make room for others that need it more. */
const STEP = 64 * 1024;

/** After how many seconds without a single byte a response that is missing counts as held back. */
const PATIENCE = 30;

/** What Blood refers to instead of a response, so that somebody can read the body ahead until the program uses it. */
class ResponseBody {
  #response;
  #use;
  /** What still has all of the body, once somebody has read ahead. @type {ReadableStream<Uint8Array> | undefined} */
  whole;
  /** @type {ReturnType<typeof readerOf> | undefined} */
  reader;
  /** How many bytes are in memory. */
  kept = 0;
  /** How many are still to come, or Infinity when the server didn't say. */
  lacks;
  /** How many bytes came in the current second. */
  lately = 0;
  /** Whether not even a step came in the last one, although it didn't wait. */
  isSlow = false;
  /** During which wait of the program it came. */
  wait;

  /**
   * @param {Response} response
   * @param {number} wait
   * @param {() => void} use tells that the program takes over
   */
  constructor(response, wait, use) {
    this.#response = response;
    this.#use = use;
    this.lacks = sizeOf(response);
    this.wait = wait;
  }

  get body() {
    this.#use();
    return this.whole ?? this.#response.body;
  }

  /** @returns {Promise<ArrayBuffer>} */
  arrayBuffer() {
    this.#use();
    return stream.read(this.whole ?? this.#response);
  }
}

/** The requests to servers of one kind, and what they answer. */
class Traffic {
  /** The limits of the requests that wait for a response, and the second when each began. @type {Map<Limit, number>} */
  missing = new Map();
  /** The bodies of which the end isn't there yet, and that no program has used. @type {Set<ResponseBody>} */
  open = new Set();
}

/** By the `ctx` of an event, which all events of a Durable Object share. @type {WeakMap<object, ReadAhead>} */
const all = new WeakMap();

/** @param {Event} event */
export function readAheadOf({ ctx }) {
  const ahead = all.get(ctx) ?? new ReadAhead();
  all.set(ctx, ahead);
  return ahead;
}

/**
 * Reads bodies into memory that the program hasn't used yet, while it waits for other responses. Only a few can be open
 * at a time, and every further request waits. The rest of a large body doesn't come before somebody reads the beginning.
 * So the program would wait for the other responses, and they for the program.
 *
 * Only a whole body lets another response in, and the beginnings of many would soon fill the memory. So the less is left
 * of that, the fewer of them go on.
 */
class ReadAhead {
  #internet = new Traffic();
  /**
   * Any number of other Workers and Durable Objects can answer at a time, and those on the internet don't notice. But a
   * Durable Object can pass on bodies from there, and behind a binding can also be a server that wants a certificate.
   */
  #bindings = new Traffic();
  /** Those to servers on the internet. @type {Set<WebSocket>} */
  #sockets = new Set();
  /** The open bodies that need room to go on, and what has them do that. @type {Map<ResponseBody, () => void>} */
  #waiting = new Map();
  /** How many bytes are in memory, also of bodies that are there as a whole. */
  #kept = 0;
  /** How many times the program has waited. */
  #waits = 0;
  /** How many seconds this has watched. */
  #seconds = 0;
  /** In which of them something came last. */
  #heard = 0;
  /** Whether a request has waited for a second. */
  #isLate = false;
  /** Whether nothing came for a while. */
  #isStuck = false;
  /** @type {ReturnType<typeof setInterval> | undefined} */
  #watch;

  /** @param {object} fetcher who gets a request */
  #trafficOf(fetcher) {
    return fetcher === globalThis ? this.#internet : this.#bindings;
  }

  get #isWaiting() {
    return this.#internet.missing.size + this.#bindings.missing.size > 0;
  }

  /**
   * Has other responses make room for this one, until it is there or has failed.
   * @typedef {{ giveUp(problem: Error): void }} Limit
   * @param {Fetcher} fetcher
   * @param {Promise<Response>} response
   * @param {Limit} limit ends the request if it would wait forever
   */
  async waitFor(fetcher, response, limit) {
    const { missing } = this.#trafficOf(fetcher);
    if (!this.#isWaiting) {
      this.#waits += 1;
      this.#isStuck = false;
      // With so much in memory, the next one would only wait for a second too.
      if (this.#kept < MOST_AT_ONCE) this.#isLate = false;
    }
    missing.set(limit, this.#seconds);
    this.#share();
    try {
      return await response;
    } finally {
      missing.delete(limit);
      this.#heard = this.#seconds;
      if (!this.#isWaiting) {
        clearInterval(this.#watch);
        this.#watch = undefined;
      }
    }
  }

  /**
   * Counts a response that is there. If it has a body, this returns what Blood gets instead.
   * @param {Event} event
   * @param {Fetcher} fetcher
   * @param {Response} response
   */
  add(event, fetcher, response) {
    const traffic = this.#trafficOf(fetcher);
    const { body: source, webSocket } = response;
    let forget = () => {};
    if (webSocket && traffic === this.#internet) {
      const leave = () => {
        forget();
        this.#sockets.delete(webSocket);
      };
      this.#sockets.add(webSocket);
      forget = event.atEnd(leave);
      webSocket.addEventListener("close", leave);
      webSocket.addEventListener("error", leave);
    }
    if (!source) return;
    const use = () => {
      forget();
      traffic.open.delete(body);
      this.#waiting.delete(body);
      this.#keep(body, -body.kept);
      body.reader?.cancel().catch(() => {});
      this.#share();
    };
    const body = new ResponseBody(response, this.#waits, use);
    traffic.open.add(body);
    void this.#read(traffic, body, source);
    // Then nobody can use it any more, but it would stay open for as long as a Durable Object is awake. When the event
    // is over already, this ends it at once.
    forget = event.atEnd(() => body.body?.cancel());
    return body;
  }

  /**
   * @param {Traffic} traffic
   * @param {ResponseBody} body
   * @param {ReadableStream<Uint8Array>} source
   */
  async #read({ open }, body, source) {
    await this.#roomFor(body);
    if (!open.has(body)) return;
    const [whole, copy] = source.tee();
    body.whole = whole;
    const reader = (body.reader = readerOf(copy));
    // `tee` gives no more than this at a time.
    /** @type {Uint8Array} */
    let space = new Uint8Array(16_384);
    let step = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read(space);
        if (done || !open.has(body)) break;
        space = new Uint8Array(value.buffer);
        this.#count(body, value.length);
        step += value.length;
        if (step < STEP) continue;
        step = 0;
        await this.#roomFor(body);
      }
    } catch {
      // The other half fails too, and there the program finds out.
    }
    this.#heard = this.#seconds;
    open.delete(body);
    this.#share();
  }

  /**
   * Returns when the body can go on, or never if the program uses it before that.
   * @param {ResponseBody} body
   * @returns {Promise<void>}
   */
  #roomFor(body) {
    return new Promise((resolve) => {
      this.#waiting.set(body, resolve);
      this.#share();
    });
  }

  /**
   * @param {ResponseBody} body
   * @param {number} bytes how many came
   */
  #count(body, bytes) {
    this.#heard = this.#seconds;
    this.#keep(body, bytes);
    body.lately += bytes;
    body.lacks -= bytes;
    // Another Worker can send more than it says.
    if (body.lacks < 0) body.lacks = Infinity;
  }

  /**
   * @param {ResponseBody} body
   * @param {number} bytes how many more are in memory
   */
  #keep(body, bytes) {
    body.kept += bytes;
    this.#kept += bytes;
    keptByAll += bytes;
  }

  /** Has bodies go on, as far as that lets missing responses in. */
  #share() {
    if (!this.#isWaiting) return;
    const { missing, open } = this.#internet;
    const { missing: others, open: othersOpen } = this.#bindings;
    const taken = open.size + this.#sockets.size;
    if (taken + missing.size + othersOpen.size + others.size > LEAST_OPEN)
      this.#watch ??= setInterval(() => this.#look(), 1000);
    const heldBack = Math.max(
      Math.min(taken + missing.size - MOST_OPEN, missing.size),
      Number(this.#isStuck),
    );
    if (heldBack === 0 || this.#waiting.size === 0) return;
    const bodies = this.#isStuck ? [...open, ...othersOpen] : [...open];
    const young = bodies.filter(({ wait }) => wait === this.#waits);
    this.#goOn(young, heldBack);
    // The program may want the others as they are, and they can be much larger.
    if (young.some((body) => !this.#waiting.has(body) && !body.isSlow)) return;
    const old = bodies.filter(({ wait }) => wait !== this.#waits);
    if (taken >= MOST_OPEN || this.#isStuck) this.#goOn(old, heldBack);
  }

  /**
   * Shares out the memory. Of the bodies whose size is known, only as many go on as there are responses held back, the
   * smallest first, and only if there is room for all of these. Of the others, the one that has the most goes on for as
   * long as it can, the next one while more is left than all of these have, the third while twice as much is, and so on.
   * @param {ResponseBody[]} bodies
   * @param {number} heldBack
   */
  #goOn(bodies, heldBack) {
    bodies.sort(
      (a, b) => Number(a.isSlow) - Number(b.isSlow) || a.lacks - b.lacks || b.kept - a.kept,
    );
    let left = this.#isLate ? MOST_AHEAD - this.#kept : MOST_AT_ONCE - keptByAll;
    let begun = 0;
    for (const { lacks, kept } of bodies) if (lacks === Infinity) begun += kept;
    let known = 0;
    let unknown = 0;
    for (const body of bodies) {
      if (body.lacks < Infinity) {
        if (body.lacks > left || known++ >= heldBack) continue;
        left -= body.lacks;
      } else if (begun * unknown++ >= left) continue;
      this.#waiting.get(body)?.();
      this.#waiting.delete(body);
    }
  }

  /** Looks once a second for what keeps the requests waiting. */
  #look() {
    this.#seconds += 1;
    this.#isLate = true;
    const { missing, open } = this.#internet;
    for (const body of [...open, ...this.#bindings.open]) {
      body.isSlow = !this.#waiting.has(body) && body.lately < STEP;
      body.lately = 0;
    }
    const silenceSince = (/** @type {number} */ began) =>
      this.#seconds - Math.max(began, this.#heard);
    // More can be open than this knows of, such as a body that is on its way to the client.
    for (const began of [...missing.values(), ...this.#bindings.missing.values()])
      if (silenceSince(began) > 1) this.#isStuck = true;
    // WebSockets hold requests back too. But they are often open all day, and then a request can be just slow.
    if (open.size >= MOST_OPEN)
      for (const [limit, began] of missing)
        if (silenceSince(began) >= PATIENCE) limit.giveUp(heldBackBy(open.size));
    this.#share();
  }
}

/** @param {number} count */
const heldBackBy = (count) =>
  new Error(
    `nothing came for ${PATIENCE} seconds, probably because Cloudflare holds this response back while ${count} others ` +
      "are open, whose bodies don't end or don't fit into 96 MB: read or cancel the bodies that you have, or send " +
      "fewer requests at once",
  );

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
