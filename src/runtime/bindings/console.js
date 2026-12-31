/** `Console` in `pkg/workers/platform.blood` calls these. */
export const log = {
  log: write,

  /**
   * The same, for a message that says to which span it belongs.
   * @param {import("../event.js").Event} event
   * @param {string} span
   * @param {Parameters<typeof write>} message
   */
  logWithin(event, span, ...message) {
    event.spans.within(() => write(...message), span);
  },
};

/**
 * @param {"debug" | "info" | "log" | "warn" | "error"} method
 * @param {string} message
 * @param {{ target?: string, fields: Record<string, unknown> }} [details]
 */
function write(method, message, details) {
  console[method](details ? { message, ...details } : message);
}
