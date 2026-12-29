// The other side of the Worker in this folder: pages for it to rewrite, and a client that leaves in the middle.

const HTML = { "content-type": "text/html;charset=UTF-8" };

/**
 * A page that arrives in pieces.
 * @param {Request} request
 * @param {ExecutionContext} ctx
 * @param {(writer: WritableStreamDefaultWriter<Uint8Array>) => Promise<void>} produce
 */
function stream(request, ctx, produce) {
  const { readable, writable } = new IdentityTransformStream();
  ctx.waitUntil(
    produce(writable.getWriter()).catch(() => console.log(`nobody wants ${request.url} any more`)),
  );
  return new Response(readable, { headers: HTML });
}

const encode = (/** @type {string} */ text) => new TextEncoder().encode(text);

/** @type {Record<string, (request: Request, ctx: ExecutionContext) => Response | Promise<Response>>} */
const pages = {
  "/three": () => new Response("<P>1</P><p>2</p><p>3</p>", { headers: HTML }),
  "/nested": () => new Response("<p>1<b><p>2</p></b></p><p>3</p>", { headers: HTML }),
  "/many": () => new Response("<p>x</p>".repeat(3000), { headers: HTML }),
  "/slow": (request, ctx) =>
    stream(request, ctx, async (writer) => {
      for (let i = 1; i <= 5; i++) {
        await writer.write(encode(`<p>${i}</p>`));
        await scheduler.wait(100);
      }
      await writer.close();
    }),
  "/endless": (request, ctx) =>
    stream(request, ctx, async (writer) => {
      for (;;) {
        await writer.write(encode("<b>no paragraph</b>"));
        await scheduler.wait(100);
      }
    }),
  "/quiet": (request, ctx) =>
    stream(request, ctx, async (writer) => {
      await writer.write(encode("<p>1</p>"));
      await scheduler.wait(10_000);
    }),
  "/broken": (request, ctx) =>
    stream(request, ctx, async (writer) => {
      await writer.write(encode("<p>1</p><p>2</p>"));
      await scheduler.wait(100);
      await writer.abort(new Error("the page broke off"));
    }),
  "/length": () =>
    new Response("<p>x</p>", {
      status: 203,
      headers: { ...HTML, "content-length": "8", etag: '"1"' },
    }),
  "/unchanged": () => new Response(null, { status: 304, headers: { etag: '"1"' } }),
  "/socket": () => {
    const { 0: client, 1: socket } = new WebSocketPair();
    socket.accept();
    socket.addEventListener("message", ({ data }) => socket.send(`you said ${data}`));
    return new Response(null, { status: 101, webSocket: client });
  },
  "/script": () => new Response('"<p>"', { headers: { "content-type": "text/javascript" } }),
  "/latin": () => {
    const headers = { "content-type": "text/html;charset=latin1" };
    return new Response(Uint8Array.of(0x3c, 0x70, 0x3e, 0xe9), { headers });
  },
  "/unknown": () =>
    new Response("<p>x</p>", { headers: { "content-type": "text/html;charset=unknown" } }),
  "/zipped": async () => {
    const zipped = new Response("<p>x</p>").body?.pipeThrough(new CompressionStream("gzip"));
    return new Response(await new Response(zipped).arrayBuffer(), {
      headers: { ...HTML, "content-encoding": "gzip" },
      encodeBody: "manual",
    });
  },
};

export default {
  /**
   * @param {Request} request
   * @param {{ HTML: Fetcher }} env
   * @param {ExecutionContext} ctx
   */
  async fetch(request, env, ctx) {
    const { pathname, searchParams } = new URL(request.url);
    if (!pathname.startsWith("/leave/"))
      return pages[pathname.slice(pathname.lastIndexOf("/"))](request, ctx);
    const abort = new AbortController();
    const response = await env.HTML.fetch(request.url.replace("/leave/", "/"), {
      signal: abort.signal,
    });
    if (searchParams.has("unread")) await scheduler.wait(100);
    else await response.body?.getReader().read();
    abort.abort();
    return new Response("left");
  },
};
