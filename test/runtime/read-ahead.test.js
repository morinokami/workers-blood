import assert from "node:assert/strict";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, test, vi } from "vite-plus/test";
import { fetching } from "../../src/runtime/bindings/fetch.js";
import { stream } from "../../src/runtime/body.js";
import { Event } from "../../src/runtime/event.js";
import { readAheadOf } from "../../src/runtime/read-ahead.js";

beforeEach(() => {
  vi.useFakeTimers();
  // Node has none, but its other one does the same here.
  vi.stubGlobal("IdentityTransformStream", TransformStream);
});

// Without a limit, one that hangs would do so for minutes.
vi.setConfig({ testTimeout: 5000 });

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/**
 * What a server answers with: the parts of a body, or nothing for a response without one, which can take its time.
 * @typedef {Iterator<unknown> | AsyncIterator<unknown> | Promise<void> | void} Answer
 *
 * @typedef {object} Options
 * @property {(i: number) => number | undefined} [sizeOf] the sizes of the bodies that the servers name
 * @property {number} [timeout]
 * @property {Event} [event]
 * @property {boolean} [isBinding] whether another Worker answers, and not a server on the internet
 */

/** @type {Event[]} */
const allEvents = [];

afterEach(() => {
  // What one test left in memory would count in the next one.
  for (const event of allEvents.splice(0)) event.end();
});

/** Lets the time pass until it is there. @template T @param {Promise<T>} promise @returns {Promise<T>} */
async function inTime(promise) {
  let isThere = false;
  const done = () => (isThere = true);
  promise.then(done, done);
  for (let i = 0; i < 600 && !isThere; i++) await vi.advanceTimersByTimeAsync(100);
  assert.ok(isThere, "it isn't there after a minute");
  return promise;
}

/**
 * Cloudflare's network, as an event sees it, or all events of a Durable Object that go back to the same request of a
 * client. Eight responses can be open there, and the next one comes when the body of one of them has ended, which it
 * only does when somebody reads it.
 */
class Network {
  ctx = {};
  event = this.newEvent();
  open = 0;
  /** @type {(() => void)[]} */
  #waiting = [];

  newEvent() {
    const event = new Event("fetch", { owner: "", env: {}, ctx: this.ctx });
    allEvents.push(event);
    return event;
  }

  /**
   * Sends requests, and returns the bodies that Blood gets, or the messages of the errors.
   * @param {number} count
   * @param {(i: number) => Answer} answer
   * @param {Options} [options]
   * @returns {Promise<any[]>}
   */
  async sendAll(count, answer, { sizeOf, timeout, event = this.event, isBinding } = {}) {
    const fetcher = this.#fetcher(answer, sizeOf, isBinding);
    const requests = Array.from({ length: count }, (_, i) => get(i));
    const sent = await fetching.sendAll(event, fetcher, timeout, undefined, undefined, ...requests);
    const answers = [];
    while (sent.length > 0) {
      // Whether there is a response. Then its status, how many headers it has, those, and the body. Or else the name of an
      // error, its message, and two more.
      const [isThere, , it] = sent;
      answers.push(isThere ? sent.splice(0, 4 + 2 * Number(it)).at(-1) : sent.splice(0, 5)[2]);
    }
    assert.equal(answers.length, count);
    return answers;
  }

  /** @param {number} count @param {(i: number) => Answer} answer */
  start(count, answer) {
    const fetcher = this.#fetcher(answer);
    return Array.from({ length: count }, (_, i) =>
      fetching.start(this.event, fetcher, undefined, undefined, undefined, ...get(i)),
    );
  }

  /** @param {Answer} [answer] @returns {Promise<any>} */
  async send(answer) {
    const fetcher = this.#fetcher(() => answer);
    const sent = await fetching.send(this.event, fetcher, undefined, undefined, undefined, ...GET);
    return sent.at(-1);
  }

  /** @param {Event} event @param {boolean} [isBinding] */
  async connect(event, isBinding) {
    const webSocket = new EventTarget();
    const fetch = async () => Object.assign(new Response(), { webSocket });
    const fetcher = fetcherWith(fetch, isBinding);
    await fetching.send(event, fetcher, undefined, undefined, undefined, ...GET);
    return webSocket;
  }

  #close() {
    this.open -= 1;
    for (const goOn of this.#waiting.splice(0)) goOn();
  }

  /**
   * @param {(i: number) => Answer} answer
   * @param {(i: number) => number | undefined} [sizeOf]
   * @param {boolean} [isBinding]
   */
  #fetcher(answer, sizeOf = () => undefined, isBinding) {
    const respond = async (/** @type {number} */ i, /** @type {AbortSignal} */ signal) => {
      while (this.open === 8)
        await /** @type {Promise<void>} */ (new Promise((resolve) => this.#waiting.push(resolve)));
      signal.throwIfAborted();
      this.open += 1;
      const parts = await answer(i);
      if (!parts) {
        this.#close();
        return new Response(null, { status: 204 });
      }
      const pull = async (/** @type {ReadableStreamDefaultController} */ controller) => {
        try {
          const { done, value } = await parts.next();
          if (!done) return controller.enqueue(new TextEncoder().encode(String(value)));
          controller.close();
        } catch (error) {
          controller.error(error);
        }
        this.#close();
      };
      const cancel = () => {
        void parts.return?.();
        this.#close();
      };
      const size = sizeOf(i);
      return new Response(new ReadableStream({ pull, cancel }, { highWaterMark: 0 }), {
        headers: size === undefined ? {} : { "content-length": `${size}` },
      });
    };
    /** @param {Request} request */
    const fetch = (request) =>
      new Promise((resolve, reject) => {
        const { url, signal } = request;
        // This keeps the request, because Node 24 never aborts the signal of one that is garbage.
        signal.addEventListener("abort", () => reject(request.signal.reason));
        respond(Number(new URL(url).pathname.slice(1)), signal).then(resolve, reject);
      });
    return fetcherWith(fetch, isBinding);
  }
}

/**
 * @param {(request: Request) => Promise<any>} fetch
 * @param {boolean} [isBinding]
 * @returns {any}
 */
function fetcherWith(fetch, isBinding) {
  if (isBinding) return { fetch };
  // A call sends all of its requests before the next one can replace this.
  vi.stubGlobal("fetch", fetch);
  return globalThis;
}

/** @param {number} i @returns {[boolean, string, string, string[], null]} */
const get = (i) => [false, "GET", `https://example.com/${i}`, [], null];

const GET = get(0);

/** What Blood does with a body. @param {any} body */
const textOf = async (body) => new TextDecoder().decode(await stream.read(body));

const MEGABYTE = "x".repeat(1024 * 1024);

/** A body of so many megabytes. @param {number} size @param {(read: number) => void} [note] */
function* megabytes(size, note = () => {}) {
  for (let i = 1; i <= size; i++) {
    note(i);
    yield MEGABYTE;
  }
}

/** A body of which nothing ever comes. */
const silence = { next: () => new Promise(() => {}) };

/** @param {number} ms @returns {Promise<void>} */
const later = (ms) => new Promise((resolve) => void setTimeout(resolve, ms));

test("reads bodies ahead, because other responses don't come before that", async () => {
  const bodies = await new Network().sendAll(30, (i) => {
    if (i === 8) return;
    return (async function* () {
      yield `${i} is `;
      // Up to seven that never end leave room for the others.
      if (i < 7) await new Promise(() => {});
      if (i === 7) throw new Error("it broke off");
      yield "whole";
    })();
  });
  for (const [i, body] of bodies.slice(0, 7).entries())
    assert.equal(new TextDecoder().decode((await stream.next(body)) ?? undefined), `${i} is `);
  await assert.rejects(textOf(bodies[7]), /it broke off/);
  assert.equal(bodies[8], undefined);
  const texts = await Promise.all(bodies.slice(9).map(textOf));
  assert.deepEqual(
    texts,
    texts.map((_, i) => `${i + 9} is whole`),
  );
});

test("makes room for the next requests, too", async () => {
  const network = new Network();
  /** @param {string} name */
  const parts = function* (name) {
    yield name;
    yield* megabytes(1);
    yield "the end";
  };
  const held = await network.sendAll(3, (i) => parts(`${i}`));
  held.push(...(await network.sendAll(9, (i) => parts(`${3 + i}`))));
  for (let i = 12; i < 25; i++) held.push(await network.send(parts(`${i}`)));

  // Whoever uses a body sees nothing of all this.
  const uses = [
    textOf,
    async (/** @type {any} */ body) => {
      let text = "";
      for (let chunk; (chunk = await stream.next(body));) text += new TextDecoder().decode(chunk);
      return text;
    },
    async (/** @type {any} */ body) => {
      const [text, same] = await Promise.all(stream.tee(body).map(textOf));
      assert.ok(text === same);
      return text;
    },
    (/** @type {any} */ body) => new Response(stream.of(body)).text(),
  ];
  for (const [i, body] of held.entries()) {
    if (i % 5 === 4) await stream.cancel(body);
    else assert.ok((await uses[i % 5](body)) === [...parts(`${i}`)].join(""), `${i}`);
  }
  assert.equal(network.open, 0);
});

test("makes room for requests that the program doesn't wait for yet", async () => {
  const network = new Network();
  const started = network.start(20, (i) => megabytes(i % 3));
  // It does something else for a while, and then it takes them in another order.
  let here = 0;
  for (const one of started) void one.then(() => here++);
  await vi.advanceTimersByTimeAsync(100);
  assert.equal(here, 20);
  for (const [i, one] of [...started.entries()].reverse()) {
    const body = fetching.handOver(await inTime(one)).at(-1);
    assert.equal((await textOf(body)).length, (i % 3) * MEGABYTE.length);
  }
  assert.equal(network.open, 0);

  // What nobody asks for ends with the event.
  void network.start(8, () => silence);
  await vi.advanceTimersByTimeAsync(0);
  assert.equal(network.open, 8);
  network.event.end();
  assert.equal(network.open, 0);
});

test("makes room when the program has made two of its bodies", async () => {
  const network = new Network();
  const held = [];
  for (const [i, body] of (await network.sendAll(8, () => megabytes(2))).entries()) {
    const [one, other] = stream.tee(body);
    if (i % 2) {
      held.push(...stream.tee(one), ...stream.tee(other));
    } else {
      held.push(other);
      // Somebody may only look at the beginning. In Node, `cancel` waits for the other half.
      assert.equal((await stream.next(one))?.length, MEGABYTE.length);
      void stream.cancel(one);
    }
  }
  held.push(...(await network.sendAll(8, () => megabytes(2))));
  for (const body of held) assert.equal((await textOf(body)).length, 2 * MEGABYTE.length);
  assert.equal(network.open, 0);

  // A half is as large as the whole, so it knows that one is enough. `tee` itself takes the first megabyte of each.
  let read = 0;
  const answer = () => megabytes(2, () => (read += 1));
  const sizeOf = () => 2 * MEGABYTE.length;
  const others = (await network.sendAll(8, answer, { sizeOf })).map((body) => stream.tee(body));
  for (const [one] of others) void stream.cancel(one);
  await network.send();
  assert.equal(read, 9);
  for (const [, other] of others) void stream.cancel(other);

  // It finds out when they never end, too.
  for (const body of await network.sendAll(8, () => silence)) stream.tee(body);
  const late = assert.rejects(network.send(megabytes(1)), /nothing came for 30 seconds/);
  await vi.advanceTimersByTimeAsync(31_000);
  await late;
});

test("finds out that a body has failed", async () => {
  const network = new Network();
  const problem = new Error("it took too long");
  // In workerd, `tee` throws then, and after that all that the body says is that it was used.
  vi.spyOn(ReadableStream.prototype, "tee").mockImplementation(() => {
    throw problem;
  });
  const [first, second, ...others] = await network.sendAll(8, () => silence);
  const halves = stream.tee(first);
  network.open = 0;

  // They take no places any more, so this one is just slow.
  const slow = network.send(later(40_000));
  await vi.advanceTimersByTimeAsync(41_000);
  await slow;
  for (const body of [...halves, ...others]) await assert.rejects(textOf(body), problem);
  await assert.rejects(stream.next(second), problem);
});

test("counts what the program is reading", async () => {
  const object = new Network();
  function* breaking() {
    yield MEGABYTE;
    throw new Error("it broke off");
  }
  const parts = [megabytes(3), megabytes(3), breaking()];
  const begun = await object.sendAll(3, (i) => parts[i]);
  for (const body of begun) await stream.next(body);
  // No time passes here.
  for (let i = 0; i < 2; i++)
    for (const body of await object.sendAll(6, () => megabytes(2))) await stream.cancel(body);

  // What other events read can go on by itself, so there it waits a little.
  const event = object.newEvent();
  const late = object.sendAll(6, () => megabytes(2), { event });
  await vi.advanceTimersByTimeAsync(1000);
  assert.equal(object.open, 8);
  for (const body of await inTime(late)) await stream.cancel(body);

  const [one, other, broken] = begun;
  await stream.cancel(one);
  while (await stream.next(other));
  await assert.rejects(stream.next(broken), /it broke off/);
  // They are over, so nothing holds the last one back.
  let read = 0;
  const answer = (/** @type {number} */ i) =>
    i < 7 ? megabytes(2, () => (read += 1)) : later(900);
  void object.sendAll(8, answer);
  await vi.advanceTimersByTimeAsync(900);
  assert.equal(read, 0);
});

test("counts the responses of all events of a Durable Object, and WebSockets", async () => {
  const object = new Network();
  const events = [object.newEvent(), object.newEvent()];
  await Promise.all(events.map((event) => object.sendAll(6, () => megabytes(2), { event })));

  for (const kind of ["open", "closed", "to another Worker", "of another event"]) {
    const isCounted = kind === "open";
    const network = new Network();
    const event = kind === "of another event" ? network.newEvent() : network.event;
    for (let i = 0; i < 3; i++) {
      const webSocket = await network.connect(event, kind === "to another Worker");
      if (kind === "closed") webSocket.dispatchEvent(new CloseEvent("close"));
      if (isCounted) network.open += 1;
    }
    let read = 0;
    const answer = (/** @type {number} */ i) => (i ? megabytes(2, () => (read += 1)) : later(100));
    const bodies = network.sendAll(6, answer);
    await vi.advanceTimersByTimeAsync(200);
    assert.equal((await bodies).length, 6);
    assert.equal(read > 0, isCounted, kind);
  }
});

test("finds out that others are open of which it doesn't know", async () => {
  const network = new Network();
  network.open = 3;
  const bodies = network.sendAll(7, () => megabytes(2));
  await vi.advanceTimersByTimeAsync(3000);
  for (const body of await bodies) await stream.cancel(body);
  // The next time, it doesn't expect that.
  network.open = 0;
  let read = 0;
  void network.sendAll(7, (i) => (i ? megabytes(2, () => (read += 1)) : later(500)));
  await vi.advanceTimersByTimeAsync(500);
  assert.equal(read, 0);
});

test("makes room next to what somebody else has", async () => {
  // Clients can take their time, and WebSockets go on when their event is over.
  const object = new Network();
  const given = (await object.sendAll(3, () => megabytes(2))).map((body) => stream.of(body));
  await inTime(object.sendAll(6, () => megabytes(2)));
  assert.ok(given.every((body) => !body?.locked));

  const other = new Network();
  const event = other.newEvent();
  for (let i = 0; i < 3; i++) await other.connect(event);
  event.end();
  other.open = 3;
  await inTime(other.sendAll(6, () => megabytes(2)));
});

test("leaves what the program has as it is, unless there is no other way", async () => {
  const network = new Network();
  let read = 0;
  const held = await network.sendAll(7, () => megabytes(200, () => (read += 1)));
  for (const body of await network.sendAll(9, () => megabytes(3))) await stream.cancel(body);
  assert.equal(read, 0);

  // Now they have to go on. The program can take one in the same moment.
  await network.send(silence);
  void network.sendAll(1, () => later(1000));
  const body = stream.of(held[0]);
  await vi.advanceTimersByTimeAsync(1000);
  assert.equal(body?.locked, false);
  assert.ok(read > 0);
});

test("reads no more ahead than it has to", async () => {
  /**
   * How many megabytes of a long body get read while others take their time.
   * @param {number} silent how many others have a body of which nothing comes
   * @param {number} slow how many come later, without a body
   * @param {number} [ms] how much later, and the last one waits for another one of these
   * @param {number} [size] what the server says about its size
   */
  const readAhead = async (silent, slow, ms = 200, size) => {
    let read = 0;
    let isOpen = true;
    const answer = (/** @type {number} */ i) => {
      if (i > silent) return later(ms);
      if (i > 0) return silence;
      const parts = megabytes(150, (n) => (read = n));
      return {
        next: () => parts.next(),
        return() {
          isOpen = false;
          return parts.return();
        },
      };
    };
    const bodies = new Network().sendAll(1 + silent + slow, answer, { sizeOf: () => size });
    await vi.advanceTimersByTimeAsync(2 * ms);
    const [body] = await bodies;
    const atOnce = read;
    await vi.advanceTimersByTimeAsync(1000);
    // The last piece can have been on its way.
    assert.ok(read <= atOnce + 1);
    // Nobody else holds on to the body, or all that the program reads would stay in memory.
    await stream.cancel(body);
    assert.equal(isOpen, false);
    return read;
  };
  // Either all are there, or so few that Cloudflare lets others come in any case.
  assert.deepEqual([await readAhead(7, 0), await readAhead(4, 3)], [0, 0]);
  // At first it takes less, because it may be that nothing holds the others back.
  for (const [ms, most] of [
    [200, 32],
    [1200, 96],
  ])
    for (const size of [undefined, 10]) {
      const read = await readAhead(5, 3, ms, size);
      assert.ok(read >= most && read < most + 4, `read ${read} MB in ${ms} ms`);
    }
});

test("takes no more memory at once when there are many events", async () => {
  let read = 0;
  const answer = () => megabytes(40, () => (read += 1));
  const answers = Array.from({ length: 4 }, () => new Network().sendAll(9, answer));
  await vi.advanceTimersByTimeAsync(500);
  // Some more were on their way. Each event for itself would take more than 40.
  assert.ok(read >= 32 && read < 100, `read ${read} MB`);
  const all = await inTime(Promise.all(answers));
  assert.ok(all.flat().every((body) => typeof body === "object"));
});

test("waits only once before it takes more memory", async () => {
  const network = new Network();
  const held = await inTime(network.sendAll(9, () => megabytes(30)));
  // Here no time passes.
  held.push(...(await network.sendAll(9, () => megabytes(1))));
  // When the program has used all of them, it is careful again.
  for (const body of held) await stream.cancel(body);
  let read = 0;
  void network.sendAll(9, () => megabytes(90, () => (read += 1)));
  await vi.advanceTimersByTimeAsync(500);
  assert.ok(read >= 32 && read <= 48, `read ${read} MB`);
});

test("reads whole bodies ahead rather than the beginnings of all", async () => {
  const bodies = await new Network().sendAll(9, () => megabytes(9));
  for (const body of bodies) assert.equal((await textOf(body)).length, 9 * MEGABYTE.length);
  // Only one of these fits.
  await inTime(new Network().sendAll(9, () => megabytes(60)));

  // When it knows how large they are, it reads the smallest, and only as many as others wait.
  const sizes = [200, 60, 50, 9, 9, 9, 9, 9, 9, 9];
  const read = sizes.map(() => 0);
  const answer = (/** @type {number} */ i) => megabytes(sizes[i], (n) => (read[i] = n));
  const sizeOf = (/** @type {number} */ i) => sizes[i] * MEGABYTE.length;
  await inTime(new Network().sendAll(10, answer, { sizeOf }));
  assert.deepEqual(read, [0, 0, 0, 9, 9, 0, 0, 0, 0, 0]);
});

test("reads on when a body hardly gives anything", async () => {
  const bodies = new Network().sendAll(12, (i) =>
    (async function* () {
      yield* megabytes(2);
      while (i < 7) {
        await later(500);
        yield "still there";
      }
    })(),
  );
  await vi.advanceTimersByTimeAsync(10_000);
  assert.equal((await bodies).length, 12);
});

test("fails what doesn't come because the other bodies are too long", async () => {
  const object = new Network();
  await object.sendAll(5, () => silence, { event: object.newEvent() });
  const answers = Promise.all([
    new Network().sendAll(10, () => megabytes(100)),
    new Network().sendAll(10, () => silence),
    // Whoever says how long to wait gets that.
    new Network().sendAll(10, () => megabytes(100), { timeout: 40_000 }),
    // Nobody holds the last one back. It is only slow.
    new Network().sendAll(8, (i) => (i < 7 ? silence : later(40_000))),
    // In a Durable Object, another event can have some of the bodies.
    object.sendAll(5, () => silence),
  ]);
  const problems = answers.then((all) =>
    all.map((bodies) => bodies.filter((it) => typeof it === "string")),
  );
  await vi.advanceTimersByTimeAsync(45_000);
  const heldBack =
    "nothing came for 30 seconds, probably because Cloudflare holds this response back while 8 others are open, " +
    "whose bodies don't end or don't fit into 96 MB: read or cancel the bodies that you have, or send fewer requests " +
    "at once";
  const late = "The operation was aborted due to timeout";
  const both = [heldBack, heldBack];
  assert.deepEqual(await problems, [both, both, [late, late], [], both]);
});

test("waits for what is only slow", async () => {
  const slow = () => later(40_000);
  const answers = [];
  // What comes from other Workers has nothing to do with the eight.
  let read = 0;
  for (const isBinding of [true, false]) {
    const [one, other] = [new Network(), new Network()];
    await one.sendAll(8, () => megabytes(200, () => (read += 1)), { isBinding });
    answers.push(other.sendAll(1, slow, { event: one.event, isBinding: !isBinding }));
  }
  // Only the WebSockets of some servers do.
  const network = new Network();
  for (let i = 0; i < 8; i++) await network.connect(network.event);
  answers.push(network.sendAll(1, slow));
  await vi.advanceTimersByTimeAsync(1000);
  assert.equal(read, 0);
  await vi.advanceTimersByTimeAsync(44_000);
  assert.deepEqual(await Promise.all(answers), [[undefined], [undefined], [undefined]]);
});

test("leaves alone what doesn't hold a request back", async () => {
  let read = 0;
  const small = () => megabytes(5, () => (read += 1));
  // These don't fit into the memory.
  const large = () => megabytes(200, () => (read += 1));
  const sizeOf = () => 200 * MEGABYTE.length;
  const slow = () => later(900);

  // What other Workers answer doesn't count, and the only body from the internet has nothing to do with it.
  let { event } = new Network();
  await new Network().sendAll(8, small, { event, isBinding: true });
  await new Network().sendAll(1, small, { event });
  void new Network().sendAll(1, slow, { event });
  await vi.advanceTimersByTimeAsync(900);
  assert.equal(read, 0);

  // Here nine from the internet are open, because one server isn't on Cloudflare's network. The request goes to a Worker.
  ({ event } = new Network());
  await new Network().sendAll(8, large, { event, sizeOf });
  await new Network().sendAll(1, small, { event });
  void new Network().sendAll(1, slow, { event, isBinding: true });
  await vi.advanceTimersByTimeAsync(900);
  assert.equal(read, 0);

  // Only bodies from the internet hold this one back, and those don't fit.
  ({ event } = new Network());
  await new Network().sendAll(3, small, { event, isBinding: true });
  void new Network().sendAll(9, large, { event, sizeOf });
  await vi.advanceTimersByTimeAsync(900);
  assert.equal(read, 0);
});

test("makes room for a server behind a binding, too", async () => {
  // Such as one that wants a certificate.
  const network = new Network();
  const bodies = await network.sendAll(5, () => megabytes(2), { isBinding: true });
  bodies.push(...(await inTime(network.sendAll(5, () => megabytes(2)))));
  bodies.push(...(await inTime(network.sendAll(5, () => megabytes(2), { isBinding: true }))));
  for (const body of bodies) assert.equal((await textOf(body)).length, 2 * MEGABYTE.length);
});

test("reads ahead for a binding only when nothing else helps", async () => {
  let read = 0;
  // Most bindings let any number in, but this one leads to a server on the internet.
  const answer = () => megabytes(2, () => (read += 1));
  const bodies = new Network().sendAll(12, answer, { isBinding: true });
  await vi.advanceTimersByTimeAsync(1000);
  assert.equal(read, 0);
  await vi.advanceTimersByTimeAsync(1500);
  assert.equal((await bodies).length, 12);
});

test("has room again for what the program is done with", async () => {
  const network = new Network();
  const held = await inTime(network.sendAll(9, () => megabytes(60)));
  const late = assert.rejects(network.send(megabytes(1)), /nothing came for 30 seconds/);
  await vi.advanceTimersByTimeAsync(31_000);
  await late;
  for (const body of held) await stream.cancel(body);
  await inTime(network.sendAll(9, () => megabytes(60)));
});

test("ends the bodies that an event leaves behind", async () => {
  const object = new Network();
  const event = object.newEvent();
  const bodies = await object.sendAll(8, () => megabytes(2), { event });
  // What somebody else has goes on, such as the answer to a client.
  const given = new Response(stream.of(bodies[0]));
  stream.tee(bodies[1]);
  await stream.next(bodies[2]);
  await stream.next(stream.tee(bodies[3])[0]);
  event.end();
  await vi.advanceTimersByTimeAsync(0);
  assert.equal(object.open, 1);
  assert.equal((await given.text()).length, 2 * MEGABYTE.length);
});

test("lets go of a response that comes when the event is over", async () => {
  const object = new Network();
  const event = object.newEvent();
  event.end();
  /** @param {Response} response */
  const add = (response) => {
    const fetcher = /** @type {any} */ (globalThis);
    return /** @type {object} */ (readAheadOf(event).add(event, fetcher, response));
  };
  const lateSocket = () => {
    const webSocket = new EventTarget();
    add(Object.assign(new Response(), { webSocket: /** @type {any} */ (webSocket) }));
    return new WeakRef(webSocket);
  };
  const late = [1, 2, 3].flatMap(() => [new WeakRef(add(new Response("late"))), lateSocket()]);
  vi.useRealTimers();
  setFlagsFromString("--expose-gc");
  const collectGarbage = runInNewContext("gc");
  const isGone = () => late.every((it) => it.deref() === undefined);
  // V8 itself can hold on to something for a moment, such as while it optimizes a function.
  for (let i = 0; i < 50 && !isGone(); i++) {
    await later(10);
    collectGarbage();
  }
  assert.ok(isGone());
  // The object is still there.
  assert.ok(readAheadOf(event));
});

test("forgets the bodies of an event that is over", async () => {
  const object = new Network();
  const event = object.newEvent();
  await object.sendAll(8, () => silence, { event });
  event.end();
  // Otherwise this would count as held back.
  const slow = object.sendAll(1, () => later(40_000), { event: object.newEvent() });
  await vi.advanceTimersByTimeAsync(40_000);
  assert.deepEqual(await slow, [undefined]);
  // A timer would keep the object from sleeping.
  assert.equal(vi.getTimerCount(), 0);
});
