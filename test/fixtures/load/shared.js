// The same program with a single instance for all requests, which is what `Pool` is there to prevent.

import { fetch } from "../../../src/runtime/events/fetch.js";
import { Instance } from "../../../src/runtime/instance.js";
import module from "./build/worker.wasm";

const instance = new Instance(module);
const pool = /** @type {any} */ ({ run: (/** @type {any} */ event) => instance.run(event) });

export default {
  /**
   * @param {Request} request
   * @param {unknown} env
   * @param {ExecutionContext} ctx
   */
  fetch: (request, env, ctx) => fetch(pool, { owner: "", env, ctx }, request),
};
