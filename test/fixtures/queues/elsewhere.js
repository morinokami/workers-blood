// A Worker in JavaScript that gets messages from the one in Blood, and logs them.
import { WorkerEntrypoint } from "cloudflare:workers";

/**
 * Bytes are an `ArrayBuffer` here, and a `Uint8Array` on Cloudflare's network.
 * @param {unknown} body
 */
const plain = (body) =>
  body instanceof ArrayBuffer || body instanceof Uint8Array ? [...new Uint8Array(body)] : body;

export default {
  /** @param {MessageBatch} batch */
  queue({ messages }) {
    for (const { body } of messages) console.log(plain(body));
  },
};

/** Takes messages in place of a queue, and logs in which form they come. */
export class Pretended extends WorkerEntrypoint {
  /** @param {MessageSendRequest[]} messages */
  sendBatch(messages) {
    for (const { body, contentType } of messages) console.log(contentType, plain(body));
  }
}

/** Logs how long the messages have to wait. */
export class Delayed extends WorkerEntrypoint {
  /**
   * @param {MessageSendRequest[]} messages
   * @param {QueueSendBatchOptions} options
   */
  sendBatch(messages, options) {
    console.log(...messages.map(({ delaySeconds }) => delaySeconds), options.delaySeconds);
  }
}
