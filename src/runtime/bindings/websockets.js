import { closeWith, hangUp, lastTags } from "../events/websocket.js";
import { describeResponse } from "../http.js";
import { json } from "../json.js";

/**
 * @typedef {import("../event.js").Event} Event
 * @typedef {import("../events/fetch.js").FetchEvent} FetchEvent
 *
 * What a socket brought: a message, or without one the end of the connection.
 * @typedef {{ message?: string | ArrayBuffer, order: number, next?: Arrival }} Arrival
 *
 * What came on a socket and wasn't taken yet, and how the connection ended, once it has. Each arrival has the next one,
 * because taking the first one out of a long array moves all the others, and somebody can send very many.
 * @typedef {{ first?: Arrival, last?: Arrival, end?: unknown[] }} Queue
 */

/** What arrives on the sockets of an event, until Blood takes it. */
class Inbox {
  /** @type {Map<WebSocket, Queue>} */
  queues = new Map();
  /** How much has arrived so far, on all the sockets. */
  #count = 0;
  /** Goes on with whoever waits for something on this socket. @type {(socket: WebSocket) => void} */
  #wake = () => {};

  /** @param {WebSocket} socket */
  add(socket) {
    const arrive = (
      /** @type {string | ArrayBuffer | undefined} */ message,
      /** @type {unknown[]} */ ...end
    ) => {
      const queue = this.queues.get(socket);
      if (!queue) return;
      const arrival = { message, order: this.#count++ };
      if (queue.last) queue.last.next = arrival;
      else queue.first = arrival;
      queue.last = arrival;
      if (end.length > 0) queue.end = end;
      this.#wake(socket);
    };
    this.queues.set(socket, {});
    socket.binaryType = "arraybuffer";
    socket.addEventListener("message", ({ data }) => arrive(data));
    // Cloudflare reports a connection that broke as either closed or an error, and never as both.
    socket.addEventListener("close", ({ code, reason, wasClean }) =>
      arrive(undefined, code, reason, wasClean),
    );
    socket.addEventListener("error", ({ error }) => arrive(undefined, 1006, error.message, false));
    socket.accept();
  }

  /**
   * Takes what came first on one of the sockets, if anything did.
   * @param {WebSocket[]} sockets
   * @returns {[socket: WebSocket, message?: string | ArrayBuffer] | undefined}
   */
  take(sockets) {
    /** @type {{ socket: WebSocket, queue: Queue, first: Arrival } | undefined} */
    let earliest;
    for (const socket of sockets) {
      const queue = this.queues.get(socket);
      const first = queue?.first;
      if (first && (!earliest || first.order < earliest.first.order))
        earliest = { socket, queue, first };
    }
    if (!earliest) return undefined;
    const { socket, queue, first } = earliest;
    // The end of a connection stays, for whoever asks again.
    if (first.message === undefined) return [socket];
    queue.first = first.next;
    if (!queue.first) queue.last = undefined;
    return [socket, first.message];
  }

  /**
   * Waits until there is something to take, after `take` found nothing.
   * @param {WebSocket[]} sockets
   * @returns {Promise<void>}
   */
  wait(sockets) {
    return new Promise((resolve) => {
      this.#wake = (socket) => {
        if (sockets.includes(socket)) resolve();
      };
    });
  }

  /** Lets go of everything, and of what still comes: the other side can go on sending after the goodbye. */
  end() {
    this.queues.clear();
  }
}

/** @type {WeakMap<Event, Inbox>} */
const inboxes = new WeakMap();

/**
 * The inbox of the event, which has to be the one of these sockets.
 * @param {Event} event
 * @param {WebSocket[]} sockets
 */
function inboxOf(event, ...sockets) {
  const inbox = inboxes.get(event);
  if (inbox && sockets.every((socket) => inbox.queues.has(socket))) return inbox;
  throw new Error(
    "what arrives on a WebSocket that a Durable Object accepted goes to `on_websocket_message` and " +
      "`on_websocket_close`",
  );
}

/**
 * Starts to receive on a socket that belongs to the event, and closes it with `code` if Blood doesn't get to that.
 * @param {Event} event
 * @param {WebSocket} socket
 * @param {number} code
 */
function listen(event, socket, code) {
  const inbox = inboxes.get(event) ?? new Inbox();
  inboxes.set(event, inbox);
  inbox.add(socket);
  event.atEnd(() => {
    inbox.end();
    closeWith(socket, code);
  });
  return [socket];
}

/**
 * The object that is handling the event, and has the WebSockets that it accepted.
 * @param {Event} event
 * @returns {DurableObjectState}
 */
function objectOf({ ctx }) {
  if (ctx.acceptWebSocket) return ctx;
  throw new Error(
    "only a Durable Object can accept WebSockets: in a Worker, use `workers.websocket`",
  );
}

/** Makes a connection: this end of it, and a response that takes the other end to the client. */
function connection() {
  const [client, server] = Object.values(new WebSocketPair());
  return { client, server, response: new Response(null, { status: 101, webSocket: client }) };
}

/**
 * Waits for `promise`, and fails when that takes longer than `timeout`.
 * @param {Event} event
 * @param {number | undefined} timeout
 * @param {Promise<void>} promise
 */
async function inTime(event, timeout, promise) {
  if (timeout === undefined) return promise;
  /** @type {PromiseWithResolvers<never>} */
  const { promise: late, reject } = Promise.withResolvers();
  const stop = event.after(timeout, () =>
    reject(new DOMException("nothing arrived in time", "TimeoutError")),
  );
  try {
    await Promise.race([promise, late]);
  } finally {
    stop();
  }
}

/** `WebSockets.Live` in `pkg/workers/websockets.blood` calls these. */
export const websockets = {
  /**
   * @param {FetchEvent} event
   * @param {string} [protocol]
   */
  open(event, protocol) {
    const { server, response } = connection();
    event.answer(101, protocol === undefined ? [] : ["sec-websocket-protocol", protocol], response);
    const wrapUp = () => event.wrapUp();
    server.addEventListener("close", wrapUp);
    server.addEventListener("error", wrapUp);
    return listen(event, server, 1011);
  },

  /**
   * @param {FetchEvent} event
   * @param {string[]} tags
   */
  accept(event, tags) {
    const { client, server, response } = connection();
    objectOf(event).acceptWebSocket(server, tags);
    // When the handler answered with something else, nobody is at the other end, and this one would stay forever.
    event.atEnd(() => event.webSocket === client || hangUp(client, server));
    return [server, ...describeResponse(response)];
  },

  /**
   * @param {Event} event
   * @param {number} status
   * @param {Response | null} response null when there was only a status
   */
  async connect(event, status, response) {
    if (response?.webSocket) return listen(event, response.webSocket, 1001);
    // A body that nobody reads would stay in memory.
    await response?.body?.cancel();
    throw new Error(`expected a WebSocket, but the answer has status ${status}`);
  },

  /**
   * What came first on one of the sockets. If nothing did yet, this waits until something does, and Blood asks again.
   * It can be interrupted meanwhile, and a message that was taken for it then would be lost.
   * @param {Event} event
   * @param {number | undefined} timeout
   * @param {WebSocket[]} sockets
   */
  receive(event, timeout, ...sockets) {
    const inbox = inboxOf(event, ...sockets);
    return inbox.take(sockets) ?? inTime(event, timeout, inbox.wait(sockets));
  },

  /**
   * @param {WebSocket} socket
   * @param {string | Uint8Array} message
   */
  send(socket, message) {
    // The other side can leave at any moment, which is no mistake of whoever sends it something.
    if (socket.readyState === WebSocket.OPEN) socket.send(message);
  },

  /**
   * @param {WebSocket} socket
   * @param {number} code
   * @param {string} reason
   */
  close(socket, code, reason) {
    socket.close(code, reason);
  },

  /**
   * @param {Event} event
   * @param {WebSocket} socket
   */
  closed(event, socket) {
    return inboxOf(event, socket).queues.get(socket)?.end;
  },

  /**
   * @param {Event} event
   * @param {string} [tag]
   */
  list(event, tag) {
    const sockets = objectOf(event).getWebSockets(tag);
    // Cloudflare also lists the ones that are closing, such as the one that `on_websocket_close` is about.
    const open = sockets.filter((socket) => socket.readyState === WebSocket.OPEN);
    return [open.length, ...open];
  },

  /**
   * @param {Event} event
   * @param {WebSocket} socket
   */
  tags(event, socket) {
    const tags = lastTags.get(socket) ?? objectOf(event).getTags(socket);
    return [tags.length, ...tags];
  },

  /**
   * @param {WebSocket} socket
   * @param {unknown} value
   */
  attach(socket, value) {
    socket.serializeAttachment(value);
  },

  /** @param {WebSocket} socket */
  attachment(socket) {
    return json(socket.deserializeAttachment());
  },

  /**
   * @param {Event} event
   * @param {string} request
   * @param {string} response
   */
  setAutoResponse(event, request, response) {
    objectOf(event).setWebSocketAutoResponse(new WebSocketRequestResponsePair(request, response));
  },
};
