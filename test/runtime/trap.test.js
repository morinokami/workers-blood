import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { BloodTrap, explainTrap } from "../../src/runtime/trap.js";

/** What a program exports that left `code` as the kind of its trap. @param {number} code */
function exportsWith(code) {
  const memory = new WebAssembly.Memory({ initial: 1 });
  new DataView(memory.buffer).setUint32(64, code, true);
  return { memory, workers_blood_last_trap: () => 64 };
}

/** @param {string} message */
function trapped(message) {
  const error = new WebAssembly.RuntimeError(message);
  error.stack = [
    `RuntimeError: ${message}`,
    "    at __blood_trap (wasm://wasm/1:wasm-function[9]:0x10)",
    "    at app.handle (wasm://wasm/1:wasm-function[7]:0x20)",
    "    at app.main (wasm://wasm/1:wasm-function[3]:0x30)",
    "    at main (wasm://wasm/1:wasm-function[2]:0x40)",
    "    at Instance.run (file:///src/runtime/instance.js:1:1)",
  ].join("\n");
  return error;
}

test("says what went wrong and where in Blood", () => {
  const error = /** @type {BloodTrap} */ (explainTrap(exportsWith(4), trapped("unreachable")));
  assert.ok(error instanceof BloodTrap);
  assert.equal(error.message, "bounds_check in app.handle");
  assert.match(
    String(error.stack),
    /^BloodTrap: bounds_check in app.handle\n    at app.handle .*\n    at app.main .*\n    at main [^\n]*$/,
  );
});

test("knows a full stack from a wrong index", () => {
  const error = /** @type {BloodTrap} */ (
    explainTrap(exportsWith(0), trapped("memory access out of bounds"))
  );
  assert.equal(error.message, "the stack is full (see --stack) in app.handle");
});

test("makes do with what there is", () => {
  const { memory } = exportsWith(0);
  const error = /** @type {BloodTrap} */ (explainTrap({ memory }, trapped("unreachable")));
  assert.equal(error.message, "unreachable in app.handle");
  const bare = new WebAssembly.RuntimeError("divide by zero");
  bare.stack = undefined;
  assert.equal(/** @type {Error} */ (explainTrap(exportsWith(99), bare)).message, "divide by zero");
});

test("leaves the errors of JavaScript alone", () => {
  const error = new TypeError("no");
  assert.equal(explainTrap(exportsWith(4), error), error);
  assert.equal(explainTrap(exportsWith(4), undefined), undefined);
});
