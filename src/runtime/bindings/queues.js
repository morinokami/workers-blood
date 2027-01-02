import { hasBigInt } from "../json.js";

/** `Queues.Live` in `pkg/workers/queues.blood` calls these. */
export const queues = {
  /**
   * @param {Queue} queue
   * @param {number | undefined} delaySeconds
   * @param {unknown[]} contents the content type, the body and the delay of each message
   */
  async send(queue, delaySeconds, ...contents) {
    const messages = [];
    for (let i = 0; i < contents.length; i += 3) {
      const contentType = /** @type {QueueContentType} */ (contents[i]);
      const body = contents[i + 1];
      // An integer that JavaScript could round is a BigInt here, which JSON messages can't have.
      messages.push({
        body,
        contentType: contentType === "json" && hasBigInt(body) ? "v8" : contentType,
        // Without one, the delay for all of them counts.
        delaySeconds: /** @type {number | undefined} */ (contents[i + 2]),
      });
    }
    await queue.sendBatch(messages, { delaySeconds });
  },
};
