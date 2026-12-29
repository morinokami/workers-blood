// Clients for the WebSockets of a Worker that `harness.js` started.

import { randomBytes } from "node:crypto";
import { on, once } from "node:events";
import { connect as connectTcp } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

/** @typedef {Awaited<ReturnType<typeof import("./harness.js").startWorker>>} Server */

/**
 * What `promise` gives, unless that takes far too long.
 * @template T
 * @param {Promise<T>} promise
 * @returns {Promise<T>}
 */
function soon(promise) {
  const late = sleep(5000, undefined, { ref: false }).then(() =>
    Promise.reject(new Error("nothing came")),
  );
  return Promise.race([promise, late]);
}

/**
 * Connects like a browser.
 * @param {Server} server
 * @param {string} path
 * @param {string[]} [protocols]
 */
export async function connect(server, path, protocols) {
  const { url } = await server.listen();
  const socket = new WebSocket(new URL(path, url).href.replace("http", "ws"), protocols);
  socket.binaryType = "arraybuffer";
  const target = /** @type {any} */ (socket);
  const messages = on(target, "message");
  const closed = once(target, "close").then(([{ code, reason }]) => `${code} ${reason}`.trim());
  const refused = closed.then((why) => Promise.reject(new Error(`refused: ${why}`)));
  refused.catch(() => {});
  await soon(Promise.race([once(target, "open"), refused]));
  const next = async () => (await soon(messages.next())).value?.[0].data;
  return {
    socket,
    /** The next message. */
    next,
    /** Sends something, and returns the next message. @param {string | Uint8Array<ArrayBuffer>} message */
    ask(message) {
      socket.send(message);
      return next();
    },
    /** The code and the reason that the connection ended with. */
    closed: () => soon(closed),
  };
}

const HANDSHAKE_END = "\r\n\r\n";

/**
 * Connects like no proper client does: it sends any frame, and hangs up when it likes. `next` returns what the next
 * frame says, and "close" with a code and a reason for the last one.
 * @param {Server} server
 * @param {string} path
 */
export async function connectRaw(server, path) {
  const { url } = await server.listen();
  const socket = connectTcp(Number(url.port), url.hostname);
  const key = randomBytes(16).toString("base64");
  socket.write(
    `GET ${path} HTTP/1.1\r\nHost: ${url.host}\r\nUpgrade: WebSocket\r\nConnection: Upgrade\r\n` +
      `Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${key}${HANDSHAKE_END}`,
  );
  const frames = framesOf(socket);
  await soon(frames.next());
  return {
    socket,
    /**
     * @param {number} opcode
     * @param {string | Uint8Array} payload
     * @param {number} [length] what the frame says about its length
     */
    send(opcode, payload, length = Buffer.byteLength(payload)) {
      const head = Buffer.from([0x80 | opcode, 0x80 | 127, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
      head.writeBigUInt64BE(BigInt(length), 2);
      // The mask is zero, and changes nothing.
      socket.write(Buffer.concat([head, Buffer.from(payload)]));
    },
    next: async () => (await soon(frames.next())).value,
  };
}

/**
 * What the frames of a server say, after an empty text for the handshake. None of them may be long.
 * @param {import("node:net").Socket} socket
 */
async function* framesOf(socket) {
  let bytes = Buffer.alloc(0);
  let open = false;
  for await (const chunk of socket) {
    bytes = Buffer.concat([bytes, chunk]);
    const end = bytes.indexOf(HANDSHAKE_END);
    if (!open && end !== -1) {
      open = true;
      bytes = bytes.subarray(end + HANDSHAKE_END.length);
      yield "";
    }
    while (open && bytes.length >= 2 && bytes.length >= 2 + bytes[1]) {
      const payload = bytes.subarray(2, 2 + bytes[1]);
      if (bytes[0] !== 0x88) yield payload.toString();
      else
        yield payload.length > 0
          ? `close ${payload.readUInt16BE(0)} ${payload.subarray(2)}`
          : "close";
      bytes = bytes.subarray(2 + bytes[1]);
    }
  }
}
