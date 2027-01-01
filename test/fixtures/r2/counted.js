// The Worker, with a count of the instances it ever had. One whose memory has grown isn't used again.

const { Instance } = WebAssembly;
let count = 0;
WebAssembly.Instance = class extends Instance {
  /** @param {ConstructorParameters<typeof Instance>} args */
  constructor(...args) {
    super(...args);
    count++;
  }
};

// The first one is there as soon as the program is loaded.
const { default: worker } = /** @type {any} */ (await import("./build/index.js"));

export default {
  /**
   * @param {Request} request
   * @param {unknown} env
   * @param {ExecutionContext} ctx
   */
  fetch(request, env, ctx) {
    if (new URL(request.url).pathname === "/instances") return new Response(String(count));
    return worker.fetch(request, env, ctx);
  },
};
