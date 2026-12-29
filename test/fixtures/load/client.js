// A Worker that doesn't wait for the answers of the other one.

export default {
  /**
   * @param {Request} request
   * @param {{ LOAD: Fetcher & { slowly(key: string): Promise<void> } }} env
   */
  async fetch(request, { LOAD }) {
    const { pathname, searchParams } = new URL(request.url);
    if (pathname.endsWith("/talk"))
      request = new Request(request, { headers: { upgrade: "websocket" } });
    if (pathname === "/call") {
      LOAD.slowly(String(searchParams.get("key"))).catch(() => {});
      await scheduler.wait(50);
      return new Response("left");
    }
    const abort = new AbortController();
    const response = await Promise.race([
      LOAD.fetch(request, { signal: abort.signal }),
      scheduler.wait(50),
    ]);
    // By then a response that is still going on has begun.
    if (response) await response.body?.getReader().read();
    abort.abort();
    return new Response("left");
  },
};
