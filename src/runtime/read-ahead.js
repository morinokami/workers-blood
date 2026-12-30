// Bodies that nobody has read yet can keep other responses from coming, so this reads them ahead.

import { stream, streamOf } from "./body.js";

/** @typedef {import("./event.js").Event} Event */
/** @typedef {import("./body.js").BodySource} BodySource */

/**
 * How many responses Cloudflare lets an event have open at a time, as of 2026-12-30. A WebSocket is one of them for as
 * long as it is open, and any other response until all of its body is there. This only goes for servers on Cloudflare's
 * network, but nobody can tell which are.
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
  /** The response, or half of its body. */
  #source;
  #uses;
  /** What still has all of the body, once somebody has read ahead. @type {ReadableStream<Uint8Array> | undefined} */
  #whole;
  /** Of a copy, for whoever reads ahead. @type {ReturnType<typeof readerOf> | undefined} */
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
   * What to do when the program takes over, when somebody else gets the body, such as a client, when the program reads
   * it piece by piece, and with each half when it needs two.
   * @typedef {object} Uses
   * @property {() => void} take
   * @property {() => void} give
   * @property {(reader: ReadableStreamDefaultReader<Uint8Array>) => void} read
   * @property {(half: ReadableStream<Uint8Array>) => ResponseBody} hold
   *
   * @param {BodySource} source
   * @param {number} size
   * @param {number} wait
   * @param {Uses} uses
   */
  constructor(source, size, wait, uses) {
    this.#source = source;
    this.#uses = uses;
    this.lacks = size;
    this.wait = wait;
  }

  /** Has all that somebody reads of the copy wait in memory. */
  copy() {
    const [whole, copy] = split(this.#stream());
    this.#whole = whole;
    return (this.reader = readerOf(copy));
  }

  #stream() {
    return this.#whole ?? /** @type {ReadableStream<Uint8Array>} */ (streamOf(this.#source));
  }

  /** The stream, which nobody reads ahead any more. */
  take() {
    this.#uses.take();
    return this.#stream();
  }

  get body() {
    this.#uses.give();
    return this.take();
  }

  arrayBuffer() {
    this.#uses.take();
    return stream.read(this.#whole ?? this.#source);
  }

  getReader() {
    const reader = this.take().getReader();
    this.#uses.read(reader);
    return reader;
  }

  tee() {
    return halvesOf(this, this.#uses.hold);
  }

  cancel() {
    return this.take().cancel();
  }
}

/** One of two halves of a body, which stays as it is until the program uses one of them. */
class Half {
  #get;
  #hold;

  /**
   * @param {() => ResponseBody} get
   * @param {Uses["hold"]} hold
   */
  constructor(get, hold) {
    this.#get = get;
    this.#hold = hold;
  }

  take() {
    return this.#get().take();
  }

  get body() {
    return this.#get().body;
  }

  arrayBuffer() {
    return this.#get().arrayBuffer();
  }

  getReader() {
    return this.#get().getReader();
  }

  tee() {
    return halvesOf(this, this.#hold);
  }

  cancel() {
    return this.#get().cancel();
  }
}

/**
 * @param {ResponseBody | Half} whole
 * @param {Uses["hold"]} hold
 */
function halvesOf(whole, hold) {
  /** @type {ResponseBody[] | undefined} */
  let halves;
  const get = (/** @type {number} */ i) => (halves ??= split(whole.take()).map(hold))[i];
  return [0, 1].map((i) => new Half(() => get(i), hold));
}

/** The requests to servers of one kind, and what they answer. */
class Traffic {
  /**
   * The limits of the requests that wait for a response, and the event and the second in which each began.
   * @type {Map<Limit, { event: Event, began: number }>}
   */
  missing = new Map();
  /** The bodies of which the end isn't there yet, and that no program has used. @type {Set<ResponseBody>} */
  open = new Set();
  /**
   * What is open too, but only the program can read, and its event: WebSockets, and bodies that it has begun.
   * @type {Map<object, Event>}
   */
  busy = new Map();
}

/**
 * By the `ctx` of an event, which all events of a Durable Object share. Those that go back to one request of a client,
 * such as all messages of a WebSocket, also share the places. Nobody can tell which do, so this counts all of them.
 * @type {WeakMap<object, ReadAhead>}
 */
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
   * Any number of other Workers and Durable Objects can answer at a time, and those on the internet don't notice. But
   * they can pass on bodies from there, and behind a binding can also be a server that wants a certificate.
   */
  #bindings = new Traffic();
  /**
   * How many can be open without this knowing for how long: bodies that somebody else got, and WebSockets of events
   * that are over.
   */
  #lost = 0;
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
   * @param {Event} event
   * @param {Fetcher} fetcher
   * @param {Promise<Response>} response
   * @param {Limit} limit ends the request if it would wait forever
   */
  async waitFor(event, fetcher, response, limit) {
    const { missing } = this.#trafficOf(fetcher);
    if (!this.#isWaiting) {
      this.#waits += 1;
      this.#isStuck = false;
      // With so much in memory, the next one would only wait for a second too.
      if (this.#kept < MOST_AT_ONCE) this.#isLate = false;
    }
    missing.set(limit, { event, began: this.#seconds });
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
    const { body, webSocket } = response;
    if (webSocket) {
      const leave = this.#occupy(event, traffic, webSocket, () => (this.#lost += 1));
      webSocket.addEventListener("close", leave);
      webSocket.addEventListener("error", leave);
    }
    if (body) return this.#hold(event, traffic, sizeOf(response), response);
  }

  /**
   * Counts something that only the program can read, until it calls what this returns.
   * @param {Event} event
   * @param {Traffic} traffic
   * @param {object} it
   * @param {() => unknown} end what to do when the event is over before that
   */
  #occupy(event, { busy }, it, end) {
    let forget = () => {};
    const leave = () => {
      forget();
      busy.delete(it);
    };
    busy.set(it, event);
    forget = event.atEnd(() => {
      leave();
      return end();
    });
    return leave;
  }

  /**
   * Holds a body, or half of one, until the program uses it.
   * @param {Event} event
   * @param {Traffic} traffic
   * @param {number} size
   * @param {BodySource} source
   */
  #hold(event, traffic, size, source) {
    let forget = () => {};
    const body = new ResponseBody(source, size, this.#waits, {
      take: () => {
        forget();
        traffic.open.delete(body);
        this.#waiting.delete(body);
        this.#keep(body, -body.kept);
        body.reader?.cancel().catch(() => {});
        this.#share();
      },
      give: () => (this.#lost += 1),
      read: (reader) => {
        const leave = this.#occupy(event, traffic, reader, () => reader.cancel());
        reader.closed.then(leave, leave);
      },
      hold: (half) => this.#hold(event, traffic, size, half),
    });
    traffic.open.add(body);
    void this.#read(traffic, body);
    // Then nobody can use it any more, but it would stay open for as long as a Durable Object is awake. When the event
    // is over already, this ends it at once.
    forget = event.atEnd(() => body.cancel());
    return body;
  }

  /**
   * @param {Traffic} traffic
   * @param {ResponseBody} body
   */
  async #read({ open }, body) {
    await this.#roomFor(body);
    if (!open.has(body)) return;
    const reader = body.copy();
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
    const { missing, open, busy } = this.#internet;
    const { missing: others, open: othersOpen } = this.#bindings;
    const known = open.size + busy.size + missing.size + othersOpen.size + others.size;
    if (known + this.#lost > LEAST_OPEN) this.#watch ??= setInterval(() => this.#look(), 1000);
    // What another event reads goes on without this, and may not even share the places.
    const waiting = new Set([...missing.values()].map(({ event }) => event));
    const begun = [...busy.values()].filter((event) => waiting.has(event));
    const taken = open.size + begun.length;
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
    // More can be open than this has counted, such as a body that is on its way to the client.
    for (const { began } of [...missing.values(), ...this.#bindings.missing.values()])
      if (silenceSince(began) > 1) this.#isStuck = true;
    // WebSockets hold requests back too. But they are often open all day, and then a request can be just slow.
    if (open.size >= MOST_OPEN)
      for (const [limit, { began }] of missing)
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
 * Two streams with all that one still has. When that has failed, for example because its time is over, `tee` throws in
 * workerd, and all that anybody learns from then on is that the stream was used. These two say what happened to it.
 * @param {ReadableStream<Uint8Array>} stream
 * @returns {ReadableStream<Uint8Array>[]}
 */
function split(stream) {
  try {
    return stream.tee();
  } catch (error) {
    const failed = () => new ReadableStream({ start: (controller) => controller.error(error) });
    return [failed(), failed()];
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
