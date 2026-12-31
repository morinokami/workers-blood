import { encodingOf, streamOf } from "../body.js";
import { decodeText } from "../codec.js";
import { Event } from "../event.js";
import { headersOf } from "../http.js";
import { closeWith } from "./websocket.js";

/** @typedef {import("../body.js").BodySource} BodySource */

/**
 * Answers an HTTP request.
 * @param {import("../instance.js").Pool} pool
 * @param {import("../event.js").Scope} scope
 * @param {Request} request
 */
export function fetch(pool, scope, request) {
  const event = new FetchEvent(scope, request);
  if (!scope.ctx.storage) warnOfOldDate();
  pool.run(event).then(
    () => {
      if (!event.answered)
        event.giveUp(new Error("the handler returned without answering the request"));
    },
    (error) => {
      // After the response there is nobody left to tell but the log, which has this among the exceptions then.
      if (event.answered) scope.ctx.waitUntil(Promise.reject(error));
      else event.giveUp(error);
    },
  );
  return event.response;
}

let warned = false;

/**
 * Says once that the Worker's compatibility date is too old. A request has a `signal` then too, but it never aborts when
 * the client leaves.
 */
function warnOfOldDate() {
  const { Cloudflare } = /** @type {{ Cloudflare?: Cloudflare }} */ (globalThis);
  if (warned || Cloudflare?.compatibilityFlags.enable_request_signal !== false) return;
  warned = true;
  console.warn(
    "workers-blood: with this compatibility date, a Worker doesn't learn that a client has left, and what it waits " +
      "for then can stay in memory. Set it to 2026-12-01 or later.",
  );
}

/** Statuses whose responses can't have a body, not even an empty one. */
const NULL_BODY = new Set([101, 204, 205, 304]);

export class FetchEvent extends Event {
  #request;
  /** @type {PromiseWithResolvers<Response>} */
  #response = Promise.withResolvers();
  /** The client's end of a WebSocket, when the response takes it there. @type {WebSocket | null | undefined} */
  webSocket;

  /**
   * @param {import("../event.js").Scope} scope
   * @param {Request} request
   */
  constructor(scope, request) {
    super("fetch", scope);
    this.#request = request;
    // What a Durable Object has begun goes on without the client, as it does in JavaScript.
    if (!scope.ctx.storage) this.signal = request.signal ?? undefined;
  }

  get request() {
    return this.#request;
  }

  get body() {
    return this.#request.body;
  }

  arrayBuffer() {
    return this.#request.arrayBuffer();
  }

  /** The response, as soon as Blood gives one. */
  get response() {
    return this.#response.promise;
  }

  /** @param {unknown} reason */
  giveUp(reason) {
    this.#response.reject(reason);
  }

  /** The request without its body, one item to a line. None of them can hold a line break. */
  head() {
    const { method, headers, body } = this.#request;
    // On Cloudflare, the path is what the client wrote, such as `/a/%2e%2e/b`. A program that checks it has to see the
    // `/b` that `fetch` and static files make of it afterwards. On a computer, workerd has resolved it already.
    const { href } = new URL(this.#request.url);
    let head = `${method}\n${href}\n${body ? "body" : ""}\n`;
    for (const [name, value] of headers) head += `${name}\n${value}\n`;
    return head;
  }

  /**
   * Fails when the answer is out already.
   * @param {number} status what the next one would have
   * @param {unknown} [body]
   */
  expectUnanswered(status, body) {
    if (!this.answered) return;
    // This is how a failure that is meant for the client gets here after `workers.send`.
    const text = body instanceof Uint8Array ? `: ${decodeText(body, 0, body.length).trim()}` : "";
    throw new Error(
      `the response was already sent, and now there is another one with status ${status}${text}`,
    );
  }

  /**
   * Answers with something that is complete, as far as Blood is concerned.
   * @param {number} status
   * @param {string[]} headers a name, its value, the next name, and so on
   * @param {BodyInit | BodySource | null} body
   */
  respond(status, headers, body) {
    this.answer(status, headers, body);
    this.wrapUp();
  }

  /**
   * Answers with something that goes on for as long as Blood wants. Whoever calls this also calls `wrapUp` in the end.
   * @param {number} status
   * @param {string[]} headers
   * @param {BodyInit | BodySource | null} body
   */
  answer(status, headers, body) {
    this.expectUnanswered(status, body);
    // Local workerd refuses to answer a request with the request's own body.
    if (body instanceof FetchEvent)
      body = body.body?.pipeThrough(new IdentityTransformStream()) ?? null;
    const response = makeResponse(status, headers, body);
    this.#response.resolve(response);
    this.webSocket = response.webSocket;
    this.answered = true;
    // Nobody waits for the end of a body that is complete.
    if (body === null || body instanceof Uint8Array) return;
    // Cloudflare drops the response when the client is gone by now, or leaves before Cloudflare sends it.
    const { signal } = this.#request;
    if (signal?.aborted) void abandon(response);
    // workerd complains about a listener that returns a promise.
    else signal?.addEventListener("abort", () => void abandon(response), { once: true });
  }

  /**
   * Responds with a body that Blood writes to the returned writer.
   * @param {number} status
   * @param {string[]} headers
   */
  stream(status, headers) {
    const length = headers.findIndex((name, i) => i % 2 === 0 && name === "content-length");
    // With a known length, the client gets a `content-length` instead of chunks.
    const { readable, writable } =
      length === -1
        ? new IdentityTransformStream()
        : new FixedLengthStream(Number(headers[length + 1]));
    this.answer(status, headers, readable);
    const writer = writable.getWriter();
    const forget = this.atEnd(() =>
      writer.abort(new Error("the handler ended before the response did")),
    );
    const wrapUp = () => {
      forget();
      this.wrapUp();
    };
    writer.closed.then(wrapUp, wrapUp);
    return writer;
  }

  /** Fails when the client is gone. A writer only finds that out when it has something to write. */
  expectClient() {
    if (this.#request.signal?.aborted) throw new Error("the client is gone");
  }
}

/**
 * Has whoever writes the body, or listens at the other end of the WebSocket, find out that nobody takes the response.
 * They would wait for that forever.
 * @param {Response} response
 */
async function abandon({ body, webSocket }) {
  try {
    await body?.cancel();
    webSocket?.accept();
    if (webSocket) closeWith(webSocket, 1001);
  } catch {
    // Cloudflare had begun to send it after all, and then they find out by themselves.
  }
}

/**
 * @param {number} status
 * @param {string[]} flat
 * @param {BodyInit | BodySource | null} body
 */
export function makeResponse(status, flat, body) {
  const headers = headersOf(flat);
  const encodeBody = encodingOf(body) ? "manual" : "automatic";
  if (body instanceof Uint8Array && body.length === 0 && NULL_BODY.has(status)) body = null;
  if (body instanceof FetchEvent) {
    body = body.body;
  } else if (typeof body === "object" && body !== null && "body" in body) {
    // Something with a body stands for it. A response also brings its WebSocket along.
    return new Response(streamOf(body), { status, headers, webSocket: body.webSocket, encodeBody });
  }
  return new Response(body, { status, headers, encodeBody });
}
