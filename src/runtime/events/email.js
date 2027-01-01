import { idOf, mailOf } from "../bindings/email.js";
import { known } from "../body.js";
import { Event } from "../event.js";
import { headersOf } from "../http.js";

/**
 * Hands over a mail that arrived.
 * @param {import("../instance.js").Pool} pool
 * @param {import("../event.js").Scope} scope
 * @param {ForwardableEmailMessage} message
 */
export function email(pool, scope, message) {
  return pool.run(new EmailEvent(scope, message));
}

class EmailEvent extends Event {
  #message;

  /**
   * @param {import("../event.js").Scope} scope
   * @param {ForwardableEmailMessage} message
   */
  constructor(scope, message) {
    const headers = [...message.headers];
    super("email", scope, [
      message.from,
      message.to,
      message.rawSize,
      message.raw,
      headers.length,
      ...headers.flat(),
    ]);
    this.#message = message;
    known.add(message.raw);
  }

  /**
   * @param {string} to
   * @param {string[]} headers a name, its value, the next name, and so on
   */
  forward(to, headers) {
    return idOf(this.#message.forward(to, headersOf(headers)));
  }

  /** @param {import("../bindings/email.js").Mail} mail */
  reply(...mail) {
    return idOf(this.#message.reply(mailOf(...mail)));
  }

  /** @param {string} reason */
  reject(reason) {
    return this.#message.setReject(reason);
  }
}
