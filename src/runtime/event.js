import { BloodError } from "./error.js";
import { Spans } from "./spans.js";

// What woke the Worker. Blood refers to the current event as `EVENT` and calls these methods.

/** A little less than the 30 seconds that Cloudflare allows for some things, so that Blood ends before its event does. */
const TIME = 29_000;

/**
 * Where an event arrived.
 * @typedef {object} Scope
 * @property {string} owner the class that it is for, or "" for the Worker itself
 * @property {unknown} env
 * @property {any} ctx
 */

export class Event {
  #kind;
  #method;
  #details;
  /** Aborts when nobody waits for the answer any more. @type {AbortSignal | undefined} */
  signal;
  /** What runs the program for this event, for as long as it does. @type {import("./instance.js").Instance | undefined} */
  #instance;
  /** Whether the answer is out. From then on the handler doesn't stop because the client leaves. */
  answered = false;
  /** What the handler failed with. @type {Error | undefined} */
  failure;
  spans = new Spans();
  /** @type {Set<() => unknown>} */
  #cleanups = new Set();
  #isOver = false;
  /** Whether the time after the answer is running. */
  #isWrappingUp = false;

  /**
   * @param {string} kind
   * @param {Scope} scope
   * @param {unknown[]} [details] what the handler gets to know, which Blood reads from front to back
   * @param {string} [method] the method, when the event is a call
   */
  constructor(kind, { owner, env, ctx }, details = [], method = "") {
    this.#kind = kind;
    this.#method = method;
    this.#details = details;
    this.owner = owner;
    this.env = env;
    this.ctx = ctx;
  }

  /**
   * Whether Blood's handler for this kind of event should take this one.
   * @param {string} kind
   * @param {string} owner
   * @param {string} method
   */
  is(kind, owner, method) {
    return kind === this.#kind && owner === this.owner && method === this.#method
      ? this
      : undefined;
  }

  /**
   * Whether this event is for one of the Worker's classes.
   * @param {string} _kind
   * @param {string} name
   */
  isClass(_kind, name) {
    return name === this.owner ? this : undefined;
  }

  details() {
    return this.#details;
  }

  /**
   * Has the event fail, once the handler is done.
   * @param {string} message
   * @param {number} [status]
   */
  fail(message, status) {
    this.failure = new BloodError(message, status);
  }

  /**
   * Has `cleanup` run when the event is over. Blood cleans up after itself, but not when it traps or when the
   * event is cancelled, and then someone else may go on waiting for it.
   * @param {() => unknown} cleanup
   * @returns {() => void} takes that back, for what is over earlier in an event that can go on for hours
   */
  atEnd(cleanup) {
    if (this.#isOver) attempt(cleanup);
    else this.#cleanups.add(cleanup);
    return () => void this.#cleanups.delete(cleanup);
  }

  /**
   * Calls `act` after some time, unless the event is over by then. A Durable Object can't sleep before its timers went
   * off, so none of them may go on without the event.
   * @param {number} ms
   * @param {() => void} act
   * @returns {() => void} calls it off
   */
  after(ms, act) {
    const timer = setTimeout(() => {
      forget();
      act();
    }, ms);
    const forget = this.atEnd(() => clearTimeout(timer));
    return () => {
      clearTimeout(timer);
      forget();
    };
  }

  /**
   * Ends the handler if it is still busy with something for which Cloudflare allows 30 seconds, counted from now. After
   * that, Cloudflare drops the event without a word. What Blood waits for then never comes, and it would stay in memory
   * for as long as the Worker does.
   * @param {string} problem
   */
  limit(problem) {
    return this.after(TIME, () =>
      this.cancel(new Error(`${problem}, and Cloudflare allows no more`)),
    );
  }

  /**
   * Only a request can be answered: `FetchEvent` overrides this method and the next three.
   * @param {...any} _response
   * @returns {any}
   */
  expectUnanswered(..._response) {
    throw new Error(
      "there is no request to answer here: `workers.send`, `workers.stream`, `workers.rewrite_html` and " +
        "`workers.websocket` are for `on_fetch`",
    );
  }

  /** @param {...any} response */
  answer(...response) {
    return this.expectUnanswered(...response);
  }

  /** @param {...any} response */
  respond(...response) {
    return this.expectUnanswered(...response);
  }

  /** @param {...any} response */
  stream(...response) {
    return this.expectUnanswered(...response);
  }

  /** Does what `Instance.interrupt` says, while the program runs. @param {Error} [error] */
  interrupt(error) {
    this.#instance?.interrupt(error);
  }

  /** Does what `Instance.cancel` says, while the program runs. @param {unknown} reason */
  cancel(reason) {
    this.#instance?.cancel(reason);
  }

  /** Does `act` when `Instance.whenWaiting` says, and not at all once the event is over. @param {() => void} act */
  whenWaiting(act) {
    if (this.#instance) this.#instance.whenWaiting(act);
    else if (!this.#isOver) act();
  }

  /** Nobody waits for the answer any more. */
  leave() {
    if (this.answered) this.wrapUp();
    else this.cancel(this.signal?.reason);
  }

  /** The client has its answer, or is gone. */
  wrapUp() {
    // A Durable Object can go on for as long as it likes.
    if (this.#isWrappingUp || this.ctx.storage) return;
    this.#isWrappingUp = true;
    this.whenWaiting(() => this.limit("the handler went on for 30 seconds after the answer"));
  }

  /**
   * A program starts to run for the event. For a batch of messages, several can do that, one after the other.
   * @param {import("./instance.js").Instance} instance
   * @param {Tracing} [tracing]
   */
  begin(instance, tracing) {
    this.#instance = instance;
    this.#isOver = false;
    this.spans = new Spans(tracing);
  }

  /** The program is done, and the instance can have another event. Runs the cleanups. */
  end() {
    this.#instance = undefined;
    this.#isOver = true;
    this.spans.endAll();
    const cleanups = [...this.#cleanups];
    this.#cleanups.clear();
    for (const cleanup of cleanups) attempt(cleanup);
  }
}

/** Cleans up. By now nobody cares any more whether that fails. @param {() => unknown} cleanup */
function attempt(cleanup) {
  new Promise((resolve) => resolve(cleanup())).catch(() => {});
}
