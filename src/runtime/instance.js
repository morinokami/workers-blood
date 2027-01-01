// One wasm instance and the imports Blood calls through it.
//
// Blood code that waits on a promise is suspended with its stack in place (JSPI), and part of that
// stack lives in linear memory. A second call into the same instance would run on top of the first
// one's frames, and could read or overwrite them. So an instance serves one event at a time, and
// `Pool` hands each event an instance of its own.

import { nextNumber, numberOfTransaction } from "./bindings/storage.js";
import { bytesOf, decodeText, describe, encodeText, Reader, Writer } from "./codec.js";
import { describeError } from "./error.js";
import { host } from "./host.js";
import { json } from "./json.js";
import { Spans } from "./spans.js";
import { explainTrap } from "./trap.js";

/** The module name of every import. The number goes up when the imports or the encoding change. */
export const IMPORT_MODULE = "workers-blood/1";

// Fixed entries of the reference table. `pkg/workers/js.blood` names the same numbers.
const REF_EVENT = 1;
const REF_ENV = 2;
const REF_CTX = 3;
const REF_GLOBAL = 4;
const REF_HOST = 5;
const REF_FIRST_FREE = 6;

// What to do with the target: `Js.Op` in `pkg/workers/js.blood`.
const OP_CALL = 0;
const OP_GET = 1;
const OP_SET = 2;
const OP_NEW = 3;
const OP_START = 4;
const OP_WAIT = 5;
const OP_RECEIVE = 6;

// How the result crosses back: `Js.Want` in `pkg/workers/js.blood`.
const WANT_NOTHING = 0;
const WANT_REF = 1;
const WANT_BYTES = 2;
const WANT_JSON = 3;
const WANT_VALUE = 4;

/** The result is null or undefined. */
const NULLISH = -1;
/** The result is a promise, which `wait` waits for. */
const PENDING = -2;
/** The call threw. The error's encoded length is `FAILED - result`. */
const FAILED = -3;

/** How many idle instances wait for the next event. Any number run at once when they have to. */
const MAX_IDLE_INSTANCES = 16;
/**
 * An instance whose memory grew past this isn't kept, so that idle ones never take up much more than half of the 128 MB.
 */
const MAX_IDLE_MEMORY = 4 * 1024 * 1024;

export class Instance {
  /** @type {WebAssembly.Exports} */
  #exports;
  /** @type {Uint8Array} */
  #memory = new Uint8Array(0);
  /** Blood's `main`, as a function that returns a promise. @type {((...args: unknown[]) => Promise<unknown>) | undefined} */
  #main;

  /** What Blood refers to by number during the current event. @type {Map<number, unknown>} */
  #refs = new Map();
  /** The number of each of these, and how often Blood got it. @type {Map<unknown, { id: number, uses: number }>} */
  #numbers = new Map();
  #nextRef = REF_FIRST_FREE;
  /** The result Blood is about to collect with `take`. @type {Uint8Array | undefined} */
  #result;
  #reader = new Reader({
    ref: (id) => this.#deref(id),
    body: (id) => this.#handOver(id),
    binding: (name) => bindingOf(this.#refs.get(REF_ENV), this.#refs.get(REF_CTX), name),
  });
  #writer = new Writer((value) => this.#ref(value));
  /** When Blood started something, as `nextNumber` counts. @type {WeakMap<Promise<unknown>, number>} */
  #beginnings = new WeakMap();
  /**
   * The promise Blood is about to `wait` for. Once it has a result, Blood no longer needs the reference `spends`, and
   * `finish` gets that result.
   * @type {{ promise: PromiseLike<unknown>, want: number, spends?: number, finish?: Function } | undefined}
   */
  #pending;
  /** Throws at the point where Blood waits, if it does. @type {((reason: unknown) => void) | undefined} */
  #interrupt;
  /** What to do as soon as Blood waits for something. @type {(() => void)[]} */
  #atWait = [];
  /** @type {{ reason: unknown } | undefined} */
  #cancelled;
  /** What the next wait fails with. @type {Error | undefined} */
  #interruption;
  /** Whether `main` only runs to tell what it handles. */
  #describing;
  #spans = new Spans();

  /**
   * @param {WebAssembly.Module} module
   * @param {boolean} [describing]
   */
  constructor(module, describing = false) {
    this.#describing = describing;
    const instance = new WebAssembly.Instance(module, {
      [IMPORT_MODULE]: {
        call: this.#call.bind(this),
        // Only these two suspend. A suspending import costs a turn of the event loop even when it
        // has its answer at hand, and cannot be called from a synchronous callback.
        wait: this.#suspending(() => this.#wait()),
        sleep: this.#suspending((/** @type {number} */ ms) => this.#sleep(ms)),
        take: this.#take.bind(this),
        release: this.#release.bind(this),
        // Not `Date.now` itself, because a test can put another clock in place when the instance is there already.
        now: () => Date.now(),
        random: this.#random.bind(this),
      },
    });
    this.#exports = instance.exports;
  }

  /** Whether the next event can have this instance, now that `run` is over and didn't reject. */
  get isReusable() {
    return !this.#cancelled && this.#bytes().length <= MAX_IDLE_MEMORY;
  }

  /**
   * Runs `main` for one event. When this rejects, the instance is spent: its stack and its heap are as
   * the trap or the interrupt left them.
   * @param {import("./event.js").Event} event
   */
  async run(event) {
    if (!WebAssembly.promising) {
      throw new Error(
        "workers-blood needs JavaScript Promise Integration, which this runtime doesn't have: " +
          "update the npm package wrangler",
      );
    }
    this.#begin(event);
    try {
      this.#main ??= WebAssembly.promising(this.#start());
      // Blood's `main` takes the arguments of C's, of which a Worker has none.
      await this.#main(0, 0, 0);
    } catch (error) {
      throw explainTrap(this.#exports, error);
    } finally {
      this.#refs = new Map();
      this.#numbers = new Map();
      this.#result = undefined;
      this.#pending = undefined;
      this.#interruption = undefined;
      this.#atWait = [];
    }
  }

  /**
   * Runs `main` without an event, so that it calls `is` and `isClass` for everything it handles.
   * @param {WebAssembly.Module} module
   * @param {{ is: Function, isClass: Function, env?: undefined, ctx?: undefined }} listener
   */
  static describe(module, listener) {
    const instance = new Instance(module, true);
    instance.#begin(listener);
    try {
      instance.#start()(0, 0, 0);
    } catch (error) {
      throw explainTrap(instance.#exports, error);
    }
  }

  /**
   * Does what C code in a package wants to have done before `main`, and returns `main`. This can take the time or random
   * bytes, and Cloudflare only has those during an event.
   */
  #start() {
    /** @type {undefined | (() => void)} */ (this.#exports.__wasm_call_ctors)?.();
    return /** @type {Function} */ (this.#exports.main);
  }

  /**
   * Makes an import that suspends Blood until its promise settles. Describing takes no such thing, and
   * works without JSPI.
   * @param {(...args: any[]) => Promise<unknown>} fn
   */
  #suspending(fn) {
    if (this.#describing || !WebAssembly.Suspending) return () => {};
    return new WebAssembly.Suspending(fn);
  }

  /** @param {{ env?: unknown, ctx?: unknown, spans?: import("./spans.js").Spans }} event */
  #begin(event) {
    this.#spans = event.spans ?? new Spans();
    this.#nextRef = REF_FIRST_FREE;
    this.#refs = new Map(
      /** @type {[number, unknown][]} */ ([
        [REF_EVENT, event],
        [REF_ENV, event.env],
        [REF_CTX, event.ctx],
        [REF_GLOBAL, globalThis],
        [REF_HOST, host],
      ]),
    );
  }

  /**
   * Ends the event where it waits, now or the next time it does. Blood gets no say: code after the
   * wait could mistake the interruption for an answer, and write something wrong because of it.
   * @param {unknown} reason
   */
  cancel(reason) {
    this.#cancelled = { reason };
    this.#interrupt?.(reason);
  }

  /**
   * Does `act` while Blood waits for something: now, or as soon as it does. Nothing else can happen before that, and on
   * Cloudflare the clock stands still too. So a listener or a timer is only needed then. Many programs never wait, or not
   * any more once they have answered.
   * @param {() => void} act
   */
  whenWaiting(act) {
    if (this.#interrupt) act();
    else this.#atWait.push(act);
  }

  /**
   * Has the call that Blood waits for fail with `error`, or the next one it waits for. Unlike `cancel`, this lets
   * Blood deal with it and go on.
   * @param {Error} [error] without one, a call that hasn't failed yet no longer will
   */
  interrupt(error) {
    this.#interruption = error;
    if (error) this.#interrupt?.(error);
  }

  #bytes() {
    const { buffer } = /** @type {WebAssembly.Memory} */ (this.#exports.memory);
    // Growing the memory detaches the old buffer.
    if (this.#memory.buffer !== buffer) this.#memory = new Uint8Array(buffer);
    return this.#memory;
  }

  /**
   * The number of `value`. It is always the same one, so that Blood can compare two references.
   * @param {unknown} value
   */
  #ref(value) {
    let number = this.#numbers.get(value);
    if (!number) {
      number = { id: this.#nextRef++, uses: 0 };
      this.#numbers.set(value, number);
      this.#refs.set(number.id, value);
    }
    number.uses++;
    return number.id;
  }

  /**
   * @param {number} id
   * @param {number} [op] what it is for
   * @returns {any}
   */
  #deref(id, op) {
    const value = this.#refs.get(id);
    if (value === undefined) {
      // `Promise.wait` in `pkg/workers/promises.blood` says the same in a test.
      if (op === OP_RECEIVE) {
        throw new Error(
          "this promise is gone: somebody has waited for it before. Keep the result of `wait`",
        );
      }
      throw new TypeError(
        `reference ${id} is gone: it was released, or it is a body that was used before. ` +
          "A body can be used once: `body.tee()` makes two of it, and `clone()` doesn't",
      );
    }
    return value;
  }

  /** @param {number} id */
  #release(id) {
    const value = this.#refs.get(id);
    const number = this.#numbers.get(value);
    // The fixed entries have no number here, and stay.
    if (number?.id !== id || --number.uses > 0) return;
    this.#numbers.delete(value);
    this.#refs.delete(id);
  }

  /**
   * A body that is about to be used up. Nobody can read it again, and an event can go on for hours after that.
   * @param {number} id
   */
  #handOver(id) {
    const body = this.#deref(id);
    this.#release(id);
    return body;
  }

  /**
   * Copies the last result to `to`.
   * @param {number} to
   * @param {number} length
   */
  #take(to, length) {
    const result = this.#result;
    if (result?.length !== length >>> 0)
      throw new Error("workers-blood: there is no such result to take");
    this.#result = undefined;
    this.#bytes().set(result, to >>> 0);
  }

  /**
   * Does `op` to a referenced object and reports the result, or `PENDING` when it is a promise.
   * @param {number} op
   * @param {number} target
   * @param {number} namePtr
   * @param {number} nameLen
   * @param {number} argsPtr
   * @param {number} argsLen
   * @param {number} payloadPtr
   * @param {number} payloadLen
   * @param {number} want
   * @returns {number}
   */
  #call(op, target, namePtr, nameLen, argsPtr, argsLen, payloadPtr, payloadLen, want) {
    if (this.#cancelled) throw this.#cancelled.reason;
    try {
      if (this.#describing && target !== REF_EVENT) {
        throw new Error(
          "this only works while the Worker handles an event, and not while it is being built",
        );
      }
      const bytes = this.#bytes();
      const name = decodeText(bytes, namePtr >>> 0, nameLen >>> 0);
      const args = this.#reader.read(
        bytes,
        argsPtr >>> 0,
        (argsPtr >>> 0) + (argsLen >>> 0),
        payloadPtr >>> 0,
        (payloadPtr >>> 0) + (payloadLen >>> 0),
      );
      // Without a name, because a bundle of Wrangler sets that each time (`keep_names`), which takes 0.12 µs.
      const result = this.#spans.within(() =>
        operate(op, this.#deref(target >>> 0, op), name, args),
      );
      if (op === OP_START) {
        const started = Promise.resolve(result);
        this.#beginnings.set(started, nextNumber());
        // Whoever waits for it sees the failure, and nobody has to.
        started.catch(() => {});
        return this.#ref(started);
      }
      if (op === OP_RECEIVE) {
        this.#expectToArrive(result);
        const promise = /** @type {Promise<unknown>} */ (result);
        const finish = name ? follow(host, name).value : undefined;
        this.#pending = { promise, want, spends: target >>> 0, finish };
        return PENDING;
      }
      if (isThenable(result)) {
        this.#pending = { promise: result, want };
        return PENDING;
      }
      return this.#settle(result, want);
    } catch (error) {
      return this.#fail(error);
    }
  }

  /**
   * Fails when Blood waits in a transaction for something that it started before. Cloudflare lets no result of that in
   * until the transaction is over, so Blood would wait until it takes too long. A result that is there already makes no
   * difference, or else a program could work in development, and fail now and then in production.
   * @param {any} started
   */
  #expectToArrive(started) {
    const event = /** @type {import("./event.js").Event} */ (this.#refs.get(REF_EVENT));
    const beginning = this.#beginnings.get(started);
    if (beginning !== undefined && beginning < numberOfTransaction(event)) {
      throw new Error(
        "this was started before the transaction, and Cloudflare may hold its result back until that is over: " +
          "wait for it before the transaction, or start it inside",
      );
    }
  }

  /**
   * Waits for the promise the last `call` left. JSPI suspends Blood until this settles.
   * @returns {Promise<number>}
   */
  async #wait() {
    const pending = this.#pending;
    this.#pending = undefined;
    if (!pending) throw new Error("workers-blood: there is nothing to wait for");
    let value;
    try {
      value = await this.#interruptible(pending.promise);
    } catch (error) {
      if (this.#cancelled) throw this.#cancelled.reason;
      if (error === this.#interruption) this.#interruption = undefined;
      else if (pending.spends) this.#release(pending.spends);
      return this.#fail(error);
    } finally {
      this.#interrupt = undefined;
    }
    if (pending.spends) this.#release(pending.spends);
    try {
      return this.#settle(pending.finish ? pending.finish(value) : value, pending.want);
    } catch (error) {
      return this.#fail(error);
    }
  }

  /**
   * Blood's sleep can't fail, so an interruption only ends it. The next call fails instead.
   * @param {number} ms
   */
  async #sleep(ms) {
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    try {
      await this.#interruptible(new Promise((resolve) => (timer = setTimeout(resolve, ms))));
    } catch {
      // A Durable Object couldn't sleep before it goes off.
      clearTimeout(timer);
      if (this.#cancelled) throw this.#cancelled.reason;
    } finally {
      this.#interrupt = undefined;
    }
  }

  /**
   * `promise`, or a rejection as soon as Blood is cancelled or interrupted.
   * @template T
   * @param {PromiseLike<T>} promise
   * @returns {Promise<T>}
   */
  #interruptible(promise) {
    for (const act of this.#atWait) act();
    this.#atWait.length = 0;
    return new Promise((resolve, reject) => {
      this.#interrupt = reject;
      promise.then(resolve, reject);
      if (this.#cancelled) reject(this.#cancelled.reason);
      else if (this.#interruption) reject(this.#interruption);
    });
  }

  /**
   * @param {number} to
   * @param {number} length
   */
  #random(to, length) {
    crypto.getRandomValues(this.#bytes().subarray(to >>> 0, (to >>> 0) + (length >>> 0)));
  }

  /**
   * @param {unknown} value
   * @param {number} want
   * @returns {number}
   */
  #settle(value, want) {
    if (want === WANT_NOTHING) return 0;
    if (value === undefined || value === null) return NULLISH;
    switch (want) {
      case WANT_REF:
        return this.#ref(value);
      case WANT_BYTES:
        return this.#give(bytesOf(value));
      case WANT_JSON: {
        const text = json(value);
        if (text === undefined) throw new TypeError(`${describe(value)} has no JSON form`);
        return this.#give(encodeText(text));
      }
      case WANT_VALUE:
        return this.#give(this.#writer.write(value));
      default:
        throw new Error(`workers-blood: unknown result kind ${want}`);
    }
  }

  /** @param {Uint8Array} bytes */
  #give(bytes) {
    this.#result = bytes;
    return bytes.length;
  }

  /**
   * @param {unknown} error
   * @returns {number}
   */
  #fail(error) {
    return FAILED - this.#give(this.#writer.write(...describeError(error)));
  }
}

/**
 * @param {number} op
 * @param {any} target
 * @param {string} name
 * @param {any[]} args
 * @returns {unknown}
 */
function operate(op, target, name, args) {
  switch (op) {
    case OP_CALL:
    case OP_START: {
      const { owner, value, key } = follow(target, name);
      if (typeof value !== "function")
        throw new TypeError(`${describe(owner)} has no method ${key}`);
      return Reflect.apply(value, owner, args);
    }
    case OP_GET:
      return follow(target, name).value;
    case OP_SET: {
      const { owner, key } = follow(target, name);
      owner[key] = args[0];
      return undefined;
    }
    case OP_NEW: {
      const { value } = follow(target, name);
      if (typeof value !== "function") throw new TypeError(`${name} is not a constructor`);
      return Reflect.construct(value, args);
    }
    case OP_WAIT:
    case OP_RECEIVE:
      return target;
    default:
      throw new Error(`workers-blood: unknown operation ${op}`);
  }
}

/**
 * What the Worker's configuration binds to a name, or else the Worker's own class of that name.
 * @param {any} env
 * @param {any} ctx
 * @param {string} name
 */
function bindingOf(env, ctx, name) {
  const binding = env?.[name] ?? namespaceOf(ctx?.exports?.[name]);
  if (binding === undefined || binding === null) {
    throw new ReferenceError(
      ctx && !ctx.exports
        ? `the Worker's configuration has no binding called ${name}. With a compatibility date before 2025-11-17, ` +
            "the Worker needs one for its own classes too"
        : `the Worker's configuration has neither a binding nor an export called ${name}`,
    );
  }
  return binding;
}

/**
 * A class of Durable Objects is among the exports even if the configuration doesn't name it. It has no objects then.
 * @param {any} own
 */
function namespaceOf(own) {
  return typeof own === "function" && !own.idFromName ? undefined : own;
}

/**
 * Follows a dotted path, so that `crypto.subtle.digest` takes one call.
 * @param {any} target
 * @param {string} path
 */
function follow(target, path) {
  let owner = target;
  let from = 0;
  for (let dot = path.indexOf("."); dot !== -1; dot = path.indexOf(".", from)) {
    const key = path.slice(from, dot);
    const next = owner[key];
    if (next === undefined || next === null)
      throw new TypeError(`${describe(owner)} has no ${key}`);
    owner = next;
    from = dot + 1;
  }
  const key = path.slice(from);
  return { owner, key, value: owner[key] };
}

/**
 * Whether to wait for `value`. What a call over Workers RPC returns is one of these, and a function too.
 * @param {any} value
 * @returns {value is PromiseLike<unknown>}
 */
function isThenable(value) {
  return typeof value?.then === "function";
}

/** Hands out instances so that no two events ever share one. */
export class Pool {
  #module;
  #tracing;
  /** @type {Instance[]} */
  #idle = [];

  /**
   * @param {WebAssembly.Module} module
   * @param {Tracing} [tracing]
   */
  constructor(module, tracing) {
    this.#module = module;
    this.#tracing = tracing;
    // For the first instance, V8 compiles a way into JavaScript, which all others use too. Cloudflare can load a Worker
    // while the client still negotiates TLS, and then nobody has to wait for that.
    this.#idle.push(new Instance(module));
  }

  /**
   * Runs `main` for an event, on an instance nothing else is using.
   *
   * No event ever waits for another one's instance: workerd ends a request that waits for a
   * different request to settle its promise.
   * @param {import("./event.js").Event} event
   */
  run(event) {
    const done = this.#run(this.#idle.pop() ?? new Instance(this.#module), event);
    // Cloudflare drops an event when nobody waits for it any more, and then Blood would stay suspended,
    // and hold on to its instance, for as long as the isolate lives.
    event.ctx.waitUntil(done.catch(() => {}));
    return done;
  }

  /**
   * @param {Instance} instance
   * @param {import("./event.js").Event} event
   */
  async #run(instance, event) {
    event.begin(instance, this.#tracing);
    const { signal } = event;
    /** @type {(() => void) | undefined} */
    let leave;
    if (signal?.aborted) event.leave();
    else if (signal)
      instance.whenWaiting(() => {
        // Something that the program called can have aborted it.
        if (signal.aborted) return event.leave();
        leave = event.leave.bind(event);
        signal.addEventListener("abort", leave);
      });
    try {
      // When this throws, the instance is left to the garbage collector.
      await instance.run(event);
    } finally {
      if (leave) signal?.removeEventListener("abort", leave);
      event.end();
    }
    if (instance.isReusable && this.#idle.length < MAX_IDLE_INSTANCES) this.#idle.push(instance);
    if (event.failure) throw event.failure;
  }
}
