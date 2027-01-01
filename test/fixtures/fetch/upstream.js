// A Worker that tells what arrived, redirects, or takes its time.

/** A body whose second part comes after `ms`. @param {number} ms */
const parts = (ms) =>
  new ReadableStream({
    async start(controller) {
      controller.enqueue(new TextEncoder().encode("one "));
      await scheduler.wait(ms);
      controller.enqueue(new TextEncoder().encode("two"));
      controller.close();
    },
  });

/** A body that breaks off after its first part. */
const broken = () =>
  new ReadableStream({
    async start(controller) {
      controller.enqueue(new TextEncoder().encode("one "));
      await scheduler.wait(50);
      controller.error(new Error("the server is gone"));
    },
  });

/** How many bodies of `/crowded` aren't at their end yet. */
let open = 0;

export default {
  /**
   * @param {Request} request
   * @param {unknown} _env
   * @param {ExecutionContext} ctx
   */
  async fetch(request, _env, ctx) {
    const { method, url, headers, cf } = request;
    const { pathname } = new URL(url);
    if (pathname === "/redirect")
      return new Response("go there", { status: 307, headers: { location: "/arrived" } });
    if (pathname === "/slow") await scheduler.wait(5000);
    // More than one second, but not two.
    if (pathname === "/parts") return new Response(parts(1500));
    if (pathname === "/endless") return new Response(parts(5000));
    if (pathname === "/breaks-off") return new Response(broken());
    if (pathname === "/same") return new Response(await request.text());
    if (pathname.startsWith("/crowded/")) {
      // On Cloudflare's network, no more can be open at a time.
      while (open === 8) await scheduler.wait(10);
      open += 1;
      const { readable, writable } = new IdentityTransformStream();
      const { body } = new Response(`${pathname.slice(9)} `.repeat(100_000));
      const sent = /** @type {ReadableStream} */ (body).pipeTo(writable);
      ctx.waitUntil(sent.catch(() => {}).finally(() => (open -= 1)));
      return new Response(readable);
    }
    const body = await request.text();
    return Response.json({
      method,
      pathname,
      by: headers.get("x-by"),
      city: cf?.city ?? null,
      body,
    });
  },
};
