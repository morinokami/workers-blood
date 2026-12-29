// A Worker that has something to tell.

export default {
  /**
   * @param {Request} request
   * @param {unknown} _env
   * @param {ExecutionContext} ctx
   */
  fetch(request, _env, ctx) {
    console.log("asked for", { path: new URL(request.url).pathname });
    // Wrangler catches what a handler throws, and answers with a page about it. So this fails on the side.
    if (request.url.endsWith("/broken"))
      ctx.waitUntil(Promise.reject(new TypeError("this is broken")));
    return new Response("fine", { status: 202 });
  },
};
