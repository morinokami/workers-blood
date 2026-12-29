import { asBytes } from "../codec.js";
import { Event } from "../event.js";
import { json } from "../json.js";

/**
 * Handles a batch of messages. When the program traps in `Queue.Batch.each`, only the message it was at has failed, and
 * the program starts again with the others. If they had to wait for the next delivery, the same message could stop the
 * program there again, until the queue gives up on all of them.
 * @param {import("../instance.js").Pool} pool
 * @param {import("../event.js").Scope} scope
 * @param {MessageBatch} batch
 */
export async function queue(pool, scope, batch) {
  const event = new QueueEvent(scope, batch);
  let left;
  do {
    left = event.undecided.size;
    try {
      return await pool.run(event);
    } catch (error) {
      // A program that got nowhere wouldn't get further the next time either.
      if (!event.giveUpCurrent(error) || event.undecided.size === left) throw error;
    }
  } while (event.undecided.size > 0);
}

class QueueEvent extends Event {
  #queue;
  /** By ID, so that a message counts as one when the batch has it twice. The queue sees that the same way. */
  #messages;
  /** The IDs of the messages that are neither done nor on their way back to the queue. */
  undecided;
  /** The message that `Queue.Batch.each` is at. @type {Message | undefined} */
  #current;

  /**
   * @param {import("../event.js").Scope} scope
   * @param {MessageBatch} batch
   */
  constructor(scope, { queue, messages }) {
    super("queue", scope);
    this.#queue = queue;
    this.#messages = new Map(messages.map((message) => [message.id, message]));
    this.undecided = new Set(this.#messages.keys());
  }

  /** What `on_queue` in `pkg/workers/queues.blood` reads. */
  details() {
    const messages = [];
    for (const id of this.undecided) {
      const message = this.#find(id);
      try {
        messages.push(describeMessage(message));
      } catch (error) {
        this.#giveUp(message, error);
      }
    }
    return [this.#queue, messages.length, ...messages.flat()];
  }

  /** @param {string} id */
  ack(id) {
    this.#decide(id)?.ack();
  }

  /**
   * @param {string} id
   * @param {number} [delaySeconds]
   */
  retry(id, delaySeconds) {
    this.#decide(id)?.retry({ delaySeconds });
  }

  /** @param {string} [id] the message that `Queue.Batch.each` hands out next, if there is one */
  at(id) {
    this.#current = id === undefined ? undefined : this.#find(id);
  }

  /**
   * Lets the message that `Queue.Batch.each` is at fail. Returns whether it is at one.
   * @param {unknown} error
   */
  giveUpCurrent(error) {
    const message = this.#current;
    if (!message) return false;
    this.#current = undefined;
    this.#giveUp(message, error);
    return true;
  }

  /**
   * @param {Message} message
   * @param {any} error
   */
  #giveUp({ id, attempts }, error) {
    // `Queue.Batch.each` logs the messages that fail without a trap in the same form.
    console.error({
      message: "a message failed",
      fields: { queue: this.#queue, id, attempts, error: error.stack },
    });
    this.retry(id);
  }

  /**
   * The message, unless there is a decision about it. The runtime ignores a second one too, but it warns about it.
   * @param {string} id
   */
  #decide(id) {
    const message = this.#find(id);
    return this.undecided.delete(id) ? message : undefined;
  }

  /** @param {string} id */
  #find(id) {
    const message = this.#messages.get(id);
    if (!message) throw new Error(`the batch has no message ${id}`);
    return message;
  }
}

/** @param {Message} message */
function describeMessage({ id, timestamp, attempts, body }) {
  return [id, timestamp, attempts, ...describeBody(body)];
}

/** @param {unknown} body */
function describeBody(body) {
  if (typeof body === "string") return ["text", body];
  const bytes = asBytes(body);
  return bytes ? ["bytes", bytes] : ["json", json(body) ?? "null"];
}
