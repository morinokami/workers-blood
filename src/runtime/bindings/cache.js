import { FetchEvent, makeResponse } from "../events/fetch.js";
import { describeResponse, requestOf } from "../http.js";

/** `Caches.Live` in `pkg/workers/cache.blood` calls these, first with the name of a cache and with a request. */
export const cache = {
  /**
   * @param {string} name
   * @param {string} method
   * @param {string} url
   * @param {string[]} headers
   */
  async get(name, method, url, headers) {
    const response = await (await open(name)).match(requestOf(method, url, headers, null));
    return response && describeResponse(response);
  },

  /**
   * @param {string} name
   * @param {string} method
   * @param {string} url
   * @param {string[]} headers
   * @param {Parameters<typeof makeResponse>} response
   */
  async put(name, method, url, headers, ...response) {
    await (await open(name)).put(requestOf(method, url, headers, null), makeResponse(...response));
  },

  /**
   * Lets the program go on while the cache still stores the response.
   * @param {string} name
   * @param {string} method
   * @param {string} url
   * @param {string[]} headers
   * @param {ExecutionContext} ctx
   * @param {Parameters<typeof makeResponse>} response
   */
  async putLater(name, method, url, headers, ctx, ...response) {
    const stored = (await open(name))
      .put(requestOf(method, url, headers, null), makeResponse(...response))
      .catch((error) => console.error(error));
    ctx.waitUntil(stored);
    // As soon as the client has its answer, nobody can read what is left of its request.
    const [, , body] = response;
    if (body instanceof FetchEvent) await stored;
  },

  /**
   * @param {string} name
   * @param {string} method
   * @param {string} url
   * @param {string[]} headers
   */
  async delete(name, method, url, headers) {
    return [await (await open(name)).delete(requestOf(method, url, headers, null))];
  },
};

/** @param {string} name */
const open = (name) => (name ? caches.open(name) : caches.default);
