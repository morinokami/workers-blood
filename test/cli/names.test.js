import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { nameInBlood, readableNames } from "../../src/cli/names.js";

const HASH = "1a312d7e28e5f814e5dc542a8147c9f9";

test("knows what a function is called in Blood", () => {
  const cases = [
    [`blood$app_app.main$${HASH}`, "app.main"],
    [`blood$my_app_my_app.db.insert$${HASH}`, "my_app.db.insert"],
    // The label ends at 64 characters, in the middle of the hash that tells versions of a function apart.
    [`blood$${"app_app.handle_".padEnd(64, "19f1a3d5fe")}$${HASH}`, "app.handle"],
    [`blood$${"std_std.json.decode_".padEnd(64, "0a2d4523b4")}$${HASH}`, "std.json.decode"],
    [`blood$app_app.on_facade$${HASH}`, "app.on_facade"],
    ["__blood_trap_bounds_check", "__blood_trap_bounds_check"],
    ["memcpy", "memcpy"],
  ];
  for (const [symbol, name] of cases) assert.equal(nameInBlood(symbol), name);
});

/**
 * Bytes with their length in front, in two bytes, as a long section has it.
 * @param {number[][]} parts
 */
function vector(...parts) {
  const bytes = parts.flat();
  return [(bytes.length % 128) + 128, Math.floor(bytes.length / 128), ...bytes];
}

/** @param {string} value */
const text = (value) => vector([...Buffer.from(value)]);

test("puts the names in stack traces, and leaves the rest of the program alone", () => {
  const moduleName = [0, ...vector(text("module.wasm"))];
  const functionNames = [1, ...vector([1, 0], text(`blood$app_app.handle$${HASH}`))];
  const wasm = [
    [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0],
    // A function that takes nothing, returns nothing, is exported as "f", and traps.
    [1, 4, 1, 0x60, 0, 0],
    [3, 2, 1, 0],
    [7, 5, 1, 1, 0x66, 0, 0],
    [10, 5, 1, 3, 0, 0, 11],
    [0, ...vector(text("name"), moduleName, functionNames)],
    [0, ...vector(text("other"), [1, 2, 3])],
  ];
  const module = new /** @type {any} */ (WebAssembly.Module)(
    readableNames(Uint8Array.from(wasm.flat())),
  );
  const [other] = WebAssembly.Module.customSections(module, "other");
  assert.deepEqual([...new Uint8Array(other)], [1, 2, 3]);
  const { f } = /** @type {any} */ (new WebAssembly.Instance(module).exports);
  assert.throws(f, (/** @type {Error} */ error) =>
    /^ +at app\.handle \(/m.test(String(error.stack)),
  );
});
