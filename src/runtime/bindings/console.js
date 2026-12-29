/** `Console` in `pkg/workers/platform.blood` calls this. */
export const log = {
  /**
   * @param {"debug" | "info" | "log" | "warn" | "error"} method
   * @param {string} message
   * @param {{ target?: string, fields: Record<string, unknown> }} [details]
   */
  log(method, message, details) {
    console[method](details ? { message, ...details } : message);
  },
};
