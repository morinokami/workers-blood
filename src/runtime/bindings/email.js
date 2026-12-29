import { headersOf } from "../http.js";

/** `Email.Live` in `pkg/workers/email.blood` calls this. */
export const email = {
  /**
   * @param {SendEmail} binding
   * @param {Mail} mail
   */
  async send(binding, ...mail) {
    // Without a recipient, the binding throws, and that is what the types want to prevent.
    return idOf(binding.send(/** @type {EmailMessageBuilder} */ (mailOf(...mail))));
  },
};

/**
 * What `workers.internal.Args.mail` in `pkg/workers/email.blood` sends. At the end comes a list for each attachment:
 * its name, type, content and the ID that the HTML has for it.
 * @typedef {string | EmailAddress} Address
 * @typedef {[string, string, Uint8Array<ArrayBuffer>, string | undefined]} File
 * @typedef {[
 *   from: Address, to: Address[] | undefined, cc: Address[] | undefined, bcc: Address[] | undefined,
 *   replyTo: Address | undefined, subject: string, text: string | undefined, html: string | undefined,
 *   headers: string[], ...files: File[],
 * ]} Mail
 */

/** @param {Mail} mail */
export function mailOf(...[from, to, cc, bcc, replyTo, subject, text, html, headers, ...files]) {
  return {
    from,
    to,
    cc,
    bcc,
    replyTo,
    subject,
    text,
    html,
    headers: Object.fromEntries(headersOf(headers)),
    attachments: files.map(attachmentOf),
  };
}

/**
 * @param {File} file
 * @returns {EmailAttachment}
 */
function attachmentOf([filename, type, content, contentId]) {
  const file = { filename, type, content };
  if (contentId === undefined) return { ...file, disposition: "attachment" };
  return { ...file, disposition: "inline", contentId };
}

/**
 * The ID that Cloudflare gives a mail. When it refuses one, the error has a `code`, which Blood gets as its name.
 * @param {Promise<EmailSendResult>} sending
 */
export async function idOf(sending) {
  try {
    return (await sending).messageId;
  } catch (error) {
    if (error instanceof Error && "code" in error) error.name = String(error.code);
    throw error;
  }
}
