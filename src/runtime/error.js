/** @param {unknown} status */
const isStatus = (status) =>
  Number.isInteger(status) && Number(status) >= 100 && Number(status) < 600;

/** What an event fails with when its handler in Blood does. */
export class BloodError extends Error {
  name = "BloodError";

  /**
   * @param {string} message the failure as text
   * @param {number} [status] the HTTP status that it stands for
   */
  constructor(message, status = 500) {
    super(message);
    // Workers RPC carries the properties of an error to the caller, but not its class.
    this.status = status;
    // The failure went back through Blood as a value, so the stack only shows how it got to the event.
    this.stack = `${this.name}: ${message}`;
  }
}

/**
 * An error in the form that `workers.internal.Reader.error` in `pkg/workers/value.blood` reads: name, message, whether
 * the same call may work the next time, and the status.
 * @param {any} error
 * @returns {[string, string, boolean, number]}
 */
export function describeError(error) {
  if (typeof error !== "object" || error === null || !("message" in error))
    return ["Error", String(error), false, 500];
  const message = String(error.message);
  // Durable Objects mark failures that may be tried again, unless the object is overloaded.
  const retryable = error.retryable === true && error.overloaded !== true;
  // Another program in Blood failed, and for this one it is as if it had called a function of its own.
  if (error.name === "BloodError")
    return ["Error", message, retryable, isStatus(error.status) ? error.status : 500];
  return [String(error.name || "Error"), message, retryable, 500];
}
