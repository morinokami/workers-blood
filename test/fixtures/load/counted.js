// The same program again, with a count of the instances it ever had.

const { Instance } = WebAssembly;
let count = 0;
WebAssembly.Instance = class extends Instance {
  /** @param {ConstructorParameters<typeof Instance>} args */
  constructor(...args) {
    super(...args);
    count++;
  }
};

const { default: worker } = /** @type {any} */ (await import("./build/index.js"));

export default class extends worker {
  /** @param {Request} request */
  fetch(request) {
    return new URL(request.url).pathname === "/count"
      ? new Response(String(count))
      : super.fetch(request);
  }
}
