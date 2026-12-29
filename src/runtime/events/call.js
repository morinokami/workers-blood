import { Event } from "../event.js";

/**
 * Calls a method of the Worker, or of one of its classes, over Workers RPC.
 * @param {import("../instance.js").Pool} pool
 * @param {import("../event.js").Scope} scope
 * @param {string} method
 * @param {unknown[]} args
 */
export async function call(pool, scope, method, args) {
  const event = new CallEvent(scope, method, args);
  await pool.run(event);
  return event.result;
}

class CallEvent extends Event {
  #args;
  /** @type {unknown} */
  result;

  /**
   * @param {import("../event.js").Scope} scope
   * @param {string} method
   * @param {unknown[]} args
   */
  constructor(scope, method, args) {
    super("call", scope, [], method);
    this.#args = args;
  }

  /** @param {number} i */
  argument(i) {
    return this.#args[i];
  }

  /** @param {unknown} result */
  reply(result) {
    this.result = result;
  }
}
