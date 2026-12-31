// The WebSockets that a Durable Object accepted. Cloudflare wakes the object for each thing that happens on them.

import { describeError } from "../error.js";
import { Event } from "../event.js";

/** @typedef {import("../instance.js").Pool} Pool @typedef {import("../event.js").Scope} Scope */

/** What is left to do for each socket. @type {WeakMap<WebSocket, Promise<void>>} */
const queues = new WeakMap();

/**
 * Handles the events of one socket one after another. Cloudflare starts the next one as soon as a handler waits for
 * anything but storage, and Blood, which remembers nothing between events, couldn't bring them in order again.
 * @param {Pool} pool
 * @param {Scope} scope
 * @param {string} kind
 * @param {WebSocket} socket
 * @param {unknown[]} details
 */
function handle(pool, scope, kind, socket, ...details) {
  const event = new Event(kind, scope, [socket, ...details]);
  const done = (queues.get(socket) ?? Promise.resolve()).then(
    () => pool.run(event),
    () => pool.run(event),
  );
  queues.set(socket, done);
  return done;
}

/**
 * The tags of sockets that are closed. Cloudflare forgets them, but what came before may still be waiting for its turn.
 * @type {WeakMap<WebSocket, string[]>}
 */
export const lastTags = new WeakMap();

/**
 * Closes a socket with this code, or without one when that isn't possible.
 * @param {WebSocket} socket
 * @param {number} code
 * @param {string} [reason]
 */
export function closeWith(socket, code, reason) {
  try {
    socket.close(code, reason);
  } catch {
    // Some codes only stand for something that nobody sent, such as 1005 for a client that gave no code. And with the
    // compatibility flag `pedantic_wpt`, there are only 1000 and the ones from 3000 to 4999.
    socket.close();
  }
}

/**
 * Answers a client that closes the connection, because it waits for that. Cloudflare does this by itself, but not for
 * sockets that can hibernate.
 * @param {DurableObjectState} ctx
 * @param {WebSocket} socket
 * @param {number} code
 * @param {string} reason
 */
function answerClose(ctx, socket, code, reason) {
  lastTags.set(socket, ctx.getTags(socket));
  closeWith(socket, code, reason);
}

/** Sockets that no client ever got the other end of. @type {WeakSet<WebSocket>} */
const unused = new WeakSet();

/**
 * Closes both ends of a connection that never got to its client. If only the server's end closed, it would go on waiting
 * for an answer, and Cloudflare would charge for a Durable Object that can't sleep meanwhile.
 * @param {WebSocket} client
 * @param {WebSocket} server
 */
export function hangUp(client, server) {
  unused.add(server);
  client.accept();
  // Nobody ever sees a code.
  client.close();
  server.close();
}

/**
 * What takes each of these events.
 * @type {Record<string, (pool: Pool, scope: Scope, socket: WebSocket, ...details: any[]) => unknown>}
 */
export const socketEvents = {
  webSocketMessage: (pool, scope, socket, message) =>
    handle(pool, scope, "webSocketMessage", socket, message),

  webSocketClose(pool, scope, socket, code, reason, wasClean) {
    answerClose(scope.ctx, socket, code, reason);
    // Nobody has left, because nobody was there.
    if (unused.has(socket)) return;
    return handle(pool, scope, "webSocketClose", socket, code, reason, wasClean);
  },

  webSocketError(pool, scope, socket, error) {
    return handle(pool, scope, "webSocketError", socket, ...describeError(error));
  },
};

/**
 * Has the sockets of a Durable Object end well when Blood has no handlers for that.
 * @param {any} prototype the class's, which has the handlers that Blood does have
 */
export function endSockets(prototype) {
  prototype.webSocketClose ??= function (/** @type {[WebSocket, number, string]} */ ...how) {
    answerClose(this.ctx, ...how);
  };
  // Cloudflare reports a connection that broke as either closed or an error, and never as both.
  prototype.webSocketError ??= function (
    /** @type {WebSocket} */ socket,
    /** @type {Error} */ error,
  ) {
    return this.webSocketClose(socket, 1006, error.message, false);
  };
}
