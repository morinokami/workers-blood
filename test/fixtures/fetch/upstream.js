// A Worker that tells what arrived, redirects, or takes its time.

/** A body whose second part comes more than a second after the first one, but not two. */
const parts = () =>
  new ReadableStream({
    async start(controller) {
      controller.enqueue(new TextEncoder().encode("one "));
      await scheduler.wait(1500);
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
    if (pathname === "/endless")
      return new Response(new ReadableStream({ pull: () => scheduler.wait(5000) }));
    if (pathname === "/parts") return new Response(parts());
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
