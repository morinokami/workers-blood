// A tail Worker for the tests. It writes the exceptions of the others to its log, which is all that the harness shows, and
// tells what they logged.

/** @type {[string, unknown][][]} */
const heard = [];

export default {
  /** @param {TraceItem[]} traces */
  tail(traces) {
    for (const { exceptions, logs } of traces) {
      for (const { name, message, stack } of exceptions)
        console.error(`${name}: ${message}\n${stack}`);
      heard.push(logs.map(({ level, message }) => [level, message]));
    }
  },

  /** The logs of every event so far. */
  fetch: () => Response.json(heard),
};
