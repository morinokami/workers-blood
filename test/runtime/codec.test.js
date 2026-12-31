import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setTimeout } from "node:timers/promises";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { test } from "vite-plus/test";
import { asBytes, MAX_DEPTH, Reader, Writer } from "../../src/runtime/codec.js";

/** Values and the bytes they cross as, in both directions. `pkg/workers/value_tests.blood` has the same bytes. @type {[unknown, string][]} */
const VALUES = [
  [undefined, "00"],
  [null, "01"],
  [false, "02"],
  [true, "03"],
  [1.5, "04 000000000000f83f"],
  [-0, "04 0000000000000080"],
  [2 ** 53 - 1, "04 ffffffffffff3f43"],
  [1 - 2 ** 53, "04 ffffffffffff3fc3"],
  [Infinity, "04 000000000000f07f"],
  [NaN, "04 000000000000f87f"],
  [2n ** 53n, "05 0000000000002000"],
  [2n ** 63n - 1n, "05 ffffffffffffff7f"],
  [-(2n ** 63n), "05 0000000000000080"],
  ["", "06 00000000"],
  ["a\0é😀", "06 08000000 6100c3a9f09f9880"],
  ["\ufeffx", "06 04000000 efbbbf78"],
  [
    "a text that isn't short, ü",
    "06 1b000000 612074657874207468617420 69736e2774 2073686f72742c20 c3bc",
  ],
  [new Uint8Array(), "07 00000000"],
  [new Uint8Array([0, 128, 255]), "07 03000000 0080ff"],
  [new Date(1500), "08 0000000000709740"],
  [[], "09 00000000"],
  [[null, [true]], "09 02000000 01 09 01000000 03"],
  [{}, "0a 00000000"],
  [{ a: "b", "": {} }, "0a 02000000 01000000 61 06 01000000 62 00000000 0a 00000000"],
  [{ ["__proto__"]: null }, "0a 01000000 09000000 5f5f70726f746f5f5f 01"],
];

/** The bytes of a value that travels on its own, a binding, a value as JSON, an object that stays in JavaScript, and a body. */
const ONLY_FROM_BLOOD =
  "0c 0e 02000000 4442 0d 10000000 7b226e223a5b312c6e756c6c2c325d7d 0b 03000000 0f 01000000";

const blood = readFileSync("pkg/workers/value_tests.blood", "utf8");

/** @param {string} hex */
const bytesOf = (hex) => Uint8Array.from(Buffer.from(hex.replaceAll(" ", ""), "hex"));

/** @param {string} hex */
const decode = (hex) => {
  // In wasm memory the values are somewhere in the middle.
  const memory = Uint8Array.from([255, ...bytesOf(hex), 255]);
  const reader = new Reader({
    ref: (id) => `reference ${id}`,
    body: (id) => `body ${id}`,
    binding: (name) => `binding ${name}`,
  });
  return reader.read(memory, 1, memory.length - 1, 0, 1);
};

/** @param {unknown} value */
const encode = (value) => {
  /** @type {object[]} */
  const refs = [];
  const writer = new Writer((object) => refs.push(object) + 40);
  return { hex: Buffer.from(writer.write(value)).toString("hex"), refs };
};

test("puts values into the same bytes as Blood, and gets them out again", () => {
  for (const [value, hex] of VALUES) {
    assert.equal(encode(value).hex, hex.replaceAll(" ", ""));
    assert.deepEqual(decode(hex), [value]);
    assert.ok(blood.includes(`"${hex}"`), `value_tests.blood doesn't have ${hex}`);
  }
  const all = VALUES.map(([, hex]) => hex).join("");
  assert.deepEqual(
    decode(all),
    VALUES.map(([value]) => value),
  );
  assert.deepEqual(decode(""), []);
});

test("replaces what isn't UTF-8 with the same characters as Blood", () => {
  const cases = {
    "06 03000000 61ff62": "a\ufffdb",
    "06 03000000 e28278": "\ufffdx",
    "06 03000000 eda080": "\ufffd\ufffd\ufffd",
    "06 05000000 c0aff09f98": "\ufffd\ufffd\ufffd",
  };
  for (const [hex, text] of Object.entries(cases)) {
    assert.deepEqual(decode(hex), [text]);
    assert.ok(blood.includes(`"${hex}"`));
  }
});

test("knows what only Blood sends", () => {
  const values = [Uint8Array.of(255), "binding DB", { n: [1, null, 2] }, "reference 3", "body 1"];
  assert.deepEqual(decode(ONLY_FROM_BLOOD), values);
  assert.ok(blood.includes(`"${ONLY_FROM_BLOOD}"`));
});

test("copies what it takes out of the memory of Blood", () => {
  const memory = bytesOf("07 01000000 05 0c");
  const reader = new Reader({ ref: String, body: String, binding: String });
  const values = reader.read(memory, 0, memory.length, 5, 6);
  memory.fill(9);
  assert.deepEqual(values, [Uint8Array.of(5), Uint8Array.of(5)]);
});

test("keeps objects that aren't plain data in JavaScript", () => {
  const kept = [new Map(), new (class Note {})(), () => {}, /x/, Promise.resolve()];
  const { hex, refs } = encode(kept);
  assert.equal(
    hex,
    `0905000000${["29", "2a", "2b", "2c", "2d"].map((id) => `0b${id}000000`).join("")}`,
  );
  assert.deepEqual(refs, kept);
  assert.equal(encode(Object.create(null)).hex, "0a00000000");
});

test("takes the bytes of every kind of buffer, and only the ones in view", () => {
  const buffer = Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8).buffer;
  assert.deepEqual(asBytes(buffer), Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8));
  assert.deepEqual(asBytes(new DataView(buffer, 2, 3)), Uint8Array.of(3, 4, 5));
  assert.deepEqual(asBytes(new Uint16Array(buffer, 4, 1)), Uint8Array.of(5, 6));
  assert.equal(asBytes("text"), undefined);
  assert.equal(encode(new Uint16Array(buffer, 4, 1)).hex, "07020000000506");
});

test("replaces what UTF-8 can't express", () => {
  assert.equal(encode("a\ud800b").hex, encode("a\ufffdb").hex);
  assert.equal(encode({ "\udc00": 1 }).hex, encode({ "\ufffd": 1 }).hex);
});

test("writes text of any length as UTF-8, wherever something else than ASCII is in it", () => {
  const hexOf = (/** @type {number} */ n) => Buffer.from(Uint32Array.of(n).buffer).toString("hex");
  for (let length = 0; length <= 100; length++) {
    const ascii = Array.from({ length }, (_, i) => String.fromCharCode((i * 31) % 128)).join("");
    for (const at of [0, length >> 1, length]) {
      for (const text of ["", "\x80", "é", "血", "🩸"].map(
        (it) => ascii.slice(0, at) + it + ascii.slice(at),
      )) {
        const utf8 = Buffer.from(text);
        const encoded = `06${hexOf(utf8.length)}${utf8.toString("hex")}`;
        // The second one begins where the first one ends.
        assert.equal(encode([text, text]).hex, `0902000000${encoded}${encoded}`);
      }
    }
  }
});

test("grows for what is large", () => {
  const [text, bytes] = ["é".repeat(100_000), new Uint8Array(300_000).fill(7)];
  assert.deepEqual(decode(encode([text, bytes, 1, text]).hex), [[text, bytes, 1, text]]);
  const words = Array.from({ length: 200 }, (_, i) => "word".repeat(i % 12));
  assert.deepEqual(decode(encode(words).hex), [words]);
});

test("has room for the little that follows something large", () => {
  for (const large of [new Uint8Array(300_000), "血".repeat(100_000)]) {
    const writer = new Writer(() => 0);
    // KV takes no metadata that is longer.
    const { buffer } = writer.write([large, "x".repeat(1024)]);
    // It would have twice the size if it had to grow again.
    assert.ok(buffer.byteLength < 310_000);
  }
});

test("has no room behind each value of a long list", () => {
  const writer = new Writer(() => 0);
  const { length, buffer } = writer.write(Array.from({ length: 64 }, () => new Uint8Array(4096)));
  // From the size of the first value, doubling it leads to the size of them all. With room, it would miss that.
  assert.ok(buffer.byteLength < 1.1 * length);
});

test("reads one call after another, also when the memory of Blood has grown", () => {
  const reader = new Reader({ ref: String, body: String, binding: String });
  const memory = bytesOf("06 01000000 61 06 01000000 62");
  assert.deepEqual(reader.read(memory, 0, 6, 0, 0), ["a"]);
  assert.deepEqual(reader.read(memory, 6, 12, 0, 0), ["b"]);
  assert.deepEqual(reader.read(memory, 0, 12, 0, 0), ["a", "b"]);
  assert.throws(() => reader.read(memory, 0, 5, 0, 0), /runs past its end/);
  const grown = bytesOf("04 000000000000f83f 0c 01020304");
  assert.deepEqual(reader.read(grown, 0, 10, 10, 12), [1.5, Uint8Array.of(1, 2)]);
  assert.deepEqual(reader.read(grown, 9, 10, 12, 14), [Uint8Array.of(3, 4)]);
});

test("writes one call after another to the same buffer, but keeps no large one", async () => {
  const writer = new Writer(() => 0);
  const first = writer.write("a longer text", [1, 2]);
  const second = writer.write("b");
  assert.equal(second.buffer, first.buffer);
  assert.equal(Buffer.from(second).toString("hex"), "060100000062");
  assert.throws(() => writer.write("c", Symbol("x")), TypeError);
  assert.equal(Buffer.from(writer.write(null, true)).toString("hex"), "0103");

  const large = new WeakRef(writer.write(new Uint8Array(1_000_000)).buffer);
  setFlagsFromString("--expose-gc");
  const collectGarbage = runInNewContext("gc");
  // V8 itself can hold on to something for a moment, such as while it optimizes a function.
  for (let i = 0; i < 50 && large.deref(); i++) {
    await setTimeout(10);
    collectGarbage();
  }
  assert.equal(large.deref(), undefined);
  assert.equal(Buffer.from(writer.write("d")).toString("hex"), "060100000064");
});

test("refuses what has no form in Blood", () => {
  assert.throws(() => encode(2n ** 63n), /9223372036854775808 does not fit in 64 bits/);
  assert.throws(() => encode([Symbol("x")]), /a symbol cannot be passed to Blood/);
  /** @type {unknown[]} */
  const circle = [];
  circle.push({ circle });
  assert.throws(() => encode(circle), /nests more than 64 levels deep/);

  /** @param {number} depth */
  const nested = (depth) => {
    /** @type {unknown} */
    let value = "core";
    for (let i = 0; i < depth; i++) value = i % 2 ? [value] : { value };
    return value;
  };
  assert.deepEqual(decode(encode(nested(MAX_DEPTH)).hex), [nested(MAX_DEPTH)]);
  assert.throws(() => encode(nested(MAX_DEPTH + 1)), RangeError);
});

test("notices bytes that aren't values", () => {
  assert.throws(() => decode("63"), /unknown tag 99/);
  assert.throws(() => decode("04 0000"), /past its end|bounds/);
  assert.throws(() => decode("09 02000000 01"), /unknown tag 255|past its end/);
  assert.throws(() => decode("06 ffffff7f 61"), /past its end/);
});
