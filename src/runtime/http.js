// Requests and responses, in the form in which they cross.

import { streamOf } from "./body.js";

/**
 * @param {string[]} flat a name, its value, the next name, and so on
 */
export function headersOf(flat) {
  const headers = new Headers();
  for (let i = 0; i < flat.length; i += 2) headers.append(flat[i], flat[i + 1]);
  return headers;
}

/**
 * The request whose head `workers.internal.Args.request_head` in `pkg/workers/fetch.blood` describes, with its body.
 * @param {string} method
 * @param {string} url
 * @param {string[]} headers
 * @param {Uint8Array | import("./body.js").BodySource | null} body
 * @param {RequestInit} [init]
 */
export function requestOf(method, url, headers, body, init) {
  const rest = { ...init, headers: headersOf(headers) };
  if (
    body &&
    "request" in body &&
    method === body.request.method &&
    (method === "GET" || method === "HEAD")
  ) {
    // Nobody can make such a request with a body, but clients can send one, and this is how to send that on.
    return new Request(new Request(url, body.request), rest);
  }
  return new Request(url, {
    ...rest,
    method,
    body: body === null || body instanceof Uint8Array ? body : streamOf(body),
  });
}

/**
 * What `workers.internal.Reader.response` in `pkg/workers/fetch.blood` reads: the status, how many headers there are,
 * each header's name and value, and the response itself when it has a body or a WebSocket.
 * @param {Response} response
 * @param {import("./body.js").BodySource} [body] what has the body instead, when the response has lost it
 */
export function describeResponse(response, body = response) {
  const headers = [...response.headers];
  const carries = response.body !== null || response.webSocket;
  return [response.status, headers.length, ...headers.flat(), carries ? body : undefined];
}
