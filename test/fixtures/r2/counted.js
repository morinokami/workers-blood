// The Worker, with a count of the instances it ever had. One whose memory has grown isn't used again.

import worker from "./build/index.js";

const { Instance } = WebAssembly;
let count = 0;
WebAssembly.Instance = class extends Instance {
  /** @param {ConstructorParameters<typeof Instance>} args */
  constructor(...args) {
    super(...args);
    count++;
  }
};

export default {
  /**
   * @param {Request} request
   * @param {unknown} env
   * @param {ExecutionContext} ctx
   */
  fetch(request, env, ctx) {
    if (new URL(request.url).pathname === "/instances") return new Response(String(count));
    return /** @type {any} */ (worker).fetch(request, env, ctx);
  },
};
