// Turns a wasm trap into an error that says what Blood code did wrong.

// In the order of `TRAPS` in the Blood compiler (`compiler/bir/types.blood`): code 1 is the first.
const KINDS = [
  "integer_overflow",
  "division_by_zero",
  "shift_out_of_bounds",
  "bounds_check",
  "requires_violation",
  "ensures_violation",
  "arena_out_of_memory",
  "step_budget_exceeded",
  "assertion_failed",
  "utf8_boundary",
  "heap_budget_exceeded",
  "callback_off_thread",
  "host_memory_limit",
  "host_depth_limit",
  "buffer_copy_budget_exceeded",
  "host_step_limit",
  "empty_read",
  "use_after_free",
  "double_free",
  "change_under_view",
  "deadlock",
];

/** Blood code trapped: an index out of range, an integer overflow, a failed `assert` and so on. */
export class BloodTrap extends Error {
  name = "BloodTrap";

  /**
   * @param {string} problem
   * @param {string[]} frames the Blood functions that were running, as lines of a stack trace
   */
  constructor(problem, frames) {
    const where = frames[0]?.trim().split(" ")[1];
    super(where ? `${problem} in ${where}` : problem);
    this.stack = [`${this.name}: ${this.message}`, ...frames].join("\n");
  }
}

/**
 * Finds out why a program stopped.
 * @param {WebAssembly.Exports} exports
 * @param {unknown} error what the wasm call threw
 * @returns {unknown} a `BloodTrap`, or `error` itself when it was JavaScript that threw it
 */
export function explainTrap(exports, error) {
  if (!(error instanceof WebAssembly.RuntimeError)) return error;
  // `src/cli/names.js` gave Blood's functions names such as `app.handle`. Others have no dot inside, and only `main`
  // says something: the optimizer may have put all the rest into it.
  const frames = (error.stack ?? "")
    .split("\n")
    .filter((line) => /^\s*at (main|\w+\.\S+) \(.*wasm-function\[/.test(line));
  // Blood checks every access to memory itself, but not that the stack has room.
  const overflow = error.message.includes("out of bounds");
  return new BloodTrap(
    overflow ? "the stack is full (see --stack)" : (recordedKind(exports) ?? error.message),
    frames,
  );
}

/**
 * The first number of the record that Blood leaves before it traps. After it come numbers for the function and the
 * expression, which only the compiler understands.
 * @param {WebAssembly.Exports} exports
 */
function recordedKind(exports) {
  const record = /** @type {undefined | (() => number)} */ (exports.workers_blood_last_trap);
  const { buffer } = /** @type {WebAssembly.Memory} */ (exports.memory);
  return record && KINDS[new DataView(buffer).getUint32(record() >>> 0, true) - 1];
}
