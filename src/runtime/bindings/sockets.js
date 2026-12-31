import { Pieces, readerOf } from "../body.js";

/** A socket, and what came from the server that nobody has read yet. */
class Connection {
  /** Whether reading waits for the server. */
  isBlocking = true;
  /** @type {Socket} */
  #socket;
  /** @type {Pieces} */
  #pieces;
  /** @type {WritableStreamDefaultWriter<Uint8Array>} */
  #writer;
  /** @type {Uint8Array} */
  #unread = new Uint8Array(0);
  #hasEnded = false;
  /** @type {unknown} */
  #failure;
  /** The read that is on its way. @type {Promise<void> | undefined} */
  #receiving;
  #forget;

  /**
   * @param {Socket} socket
   * @param {import("../event.js").Event} event
   */
  constructor(socket, event) {
    this.#socket = socket;
    this.#pieces = new Pieces(readerOf(socket.readable));
    this.#writer = socket.writable.getWriter();
    // A Durable Object would keep the connection of an event that traps, and the server its transaction.
    this.#forget = event.atEnd(() => this.close());
  }

  /** Settles when the server can be reached, or can't. */
  get opened() {
    return this.#socket.opened;
  }

  get unread() {
    return this.#unread.length;
  }

  /** Whether there is something to read, or nothing to wait for. */
  get isReadable() {
    return this.#unread.length > 0 || this.#hasEnded || this.#failure !== undefined;
  }

  /**
   * Resolves when the connection is readable. Only a call from Blood begins to read: that uses the buffer again of what
   * came before, and by then Blood has a copy.
   */
  async receive() {
    if (!this.isReadable) await (this.#receiving ??= this.#receive());
  }

  async #receive() {
    while (!this.isReadable) {
      try {
        const piece = await this.#pieces.next();
        this.#hasEnded = piece === null;
        this.#unread = piece ?? new Uint8Array(0);
      } catch (error) {
        this.#failure = error;
      }
    }
    this.#receiving = undefined;
  }

  /**
   * At most `max` bytes that are here already: none when the server is done, and null when it may send more.
   * @param {number} max
   */
  take(max) {
    if (!this.isReadable) return null;
    if (this.#unread.length === 0 && this.#failure !== undefined) throw this.#failure;
    const taken = this.#unread.subarray(0, max);
    this.#unread = this.#unread.subarray(max);
    return taken;
  }

  /** @param {Uint8Array} bytes */
  write(bytes) {
    return this.#writer.write(bytes);
  }

  /** Tells the server that nothing else comes. */
  end() {
    return this.#writer.close();
  }

  startTls() {
    // Anybody on the way could have sent these bytes, and afterwards they would pass for encrypted ones.
    if (this.unread > 0)
      throw new Error("the server sent more than it should have before the encryption");
    // That read would take the first encrypted bytes for itself.
    if (this.#receiving)
      throw new Error("the encryption can't begin while a read still waits for the server");
    this.#pieces.release();
    this.#writer.releaseLock();
    this.#socket = this.#socket.startTls();
    this.#pieces = new Pieces(readerOf(this.#socket.readable));
    this.#writer = this.#socket.writable.getWriter();
  }

  close() {
    this.#forget();
    this.#socket.close().catch(() => {});
  }
}

/** `Sockets.Live` in `pkg/workers/sockets.blood` calls these. What is here already comes without a promise to wait for. */
export const sockets = {
  /**
   * @param {import("../event.js").Event} event
   * @param {string} hostname
   * @param {number} port
   * @param {"off" | "on" | "starttls"} secureTransport
   * @param {number} [timeout] in milliseconds
   */
  async connect(event, hostname, port, secureTransport, timeout) {
    // The CLI loads this file too, in Node.js, which has no such module.
    const { connect } = await import("cloudflare:sockets");
    const connection = new Connection(
      connect({ hostname, port }, { secureTransport, allowHalfOpen: true }),
      event,
    );
    let isOpen = false;
    try {
      isOpen = await settles(connection.opened, timeout);
    } finally {
      if (!isOpen) connection.close();
    }
    return isOpen ? connection : null;
  },

  /**
   * @param {Connection} connection
   * @param {boolean} isBlocking
   */
  setBlocking(connection, isBlocking) {
    connection.isBlocking = isBlocking;
  },

  /**
   * @param {Connection} connection
   * @param {number} max
   */
  read(connection, max) {
    if (connection.isReadable) return connection.take(max);
    const received = settles(connection.receive(), connection.isBlocking ? undefined : 0);
    return received.then(() => connection.take(max));
  },

  /** @param {Connection} connection */
  unread(connection) {
    if (connection.isReadable) return [connection.unread];
    return settles(connection.receive(), 0).then(() => [connection.unread]);
  },

  /**
   * Waits until one of the connections is readable, and says which ones are.
   * @param {number | undefined} timeout in milliseconds
   * @param {Connection[]} connections
   */
  wait(timeout, ...connections) {
    const readable = areReadable(connections);
    if (timeout === 0 || readable.includes(true)) return readable;
    const received = Promise.race(connections.map((connection) => connection.receive()));
    return settles(received, timeout).then(() => areReadable(connections));
  },

  /**
   * @param {Connection} connection
   * @param {Uint8Array} bytes
   */
  write(connection, bytes) {
    return connection.write(bytes);
  },

  /** @param {Connection} connection */
  end(connection) {
    return connection.end();
  },

  /** @param {Connection} connection */
  startTls(connection) {
    connection.startTls();
  },

  /** @param {Connection} connection */
  close(connection) {
    connection.close();
  },
};

/** @param {Connection[]} connections */
function areReadable(connections) {
  return connections.map((connection) => connection.isReadable);
}

/**
 * Waits for a promise, and says whether it settled in time.
 * @param {Promise<unknown>} promise
 * @param {number} [timeout] in milliseconds: with 0, this only waits for what is there already
 */
async function settles(promise, timeout) {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  const late = new Promise((resolve) => {
    if (timeout !== undefined) timer = setTimeout(resolve, timeout, false);
  });
  try {
    return await Promise.race([promise.then(() => true), late]);
  } finally {
    clearTimeout(timer);
  }
}
