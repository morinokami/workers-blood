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

export default {
  /** @param {Request} request */
  async fetch(request) {
    const { method, url, headers, cf } = request;
    const { pathname } = new URL(url);
    if (pathname === "/redirect")
      return new Response("go there", { status: 307, headers: { location: "/arrived" } });
    if (pathname === "/slow") await scheduler.wait(5000);
    // More than one second, but not two.
    if (pathname === "/parts") return new Response(parts(1500));
    if (pathname === "/endless") return new Response(parts(5000));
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
