// Stands in for Cloudflare, and for another server: it says what it was given, or refuses it with a code.

import { WorkerEntrypoint } from "cloudflare:workers";

export default class extends WorkerEntrypoint {
  /** @param {EmailMessageBuilder} mail */
  send(mail) {
    if (mail.subject.startsWith("E_"))
      throw Object.assign(new Error("not today"), { code: mail.subject });
    const list = (/** @type {string} */ _key, /** @type {unknown} */ value) =>
      value instanceof Uint8Array ? [...value] : value;
    return { messageId: JSON.stringify(mail, list) };
  }

  /** @param {Request} request */
  async fetch(request) {
    return new Response(await request.arrayBuffer());
  }
}
