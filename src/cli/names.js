// The names of a program's functions, which stack traces show.

import { decodeText, encodeText } from "../runtime/codec.js";

const CUSTOM_SECTION = 0;
const FUNCTION_NAMES = 1;

/** Blood cuts the readable part of a symbol off here. */
const MAX_LABEL = 64;

/**
 * Gives every function the name it has in Blood, `app.handle` rather than
 * `blood$app_app.handle_19f1a3d5fe9b64a0$1a312d7e28e5f814e5dc542a8147c9f9`. That also makes the program smaller.
 * @param {Uint8Array} wasm
 */
export function readableNames(wasm) {
  const module = new Bytes(wasm);
  const parts = [module.take(8)];
  while (!module.done) {
    const start = module.at;
    const id = module.byte();
    const content = new Bytes(module.take(module.number()));
    const isNames = id === CUSTOM_SECTION && content.text() === "name";
    parts.push(
      isNames
        ? section(CUSTOM_SECTION, [vector(encodeText("name")), functionNames(content)])
        : module.since(start),
    );
  }
  return Buffer.concat(parts);
}

/**
 * The part of a `name` section that has the functions, with readable names.
 * @param {Bytes} names
 */
function functionNames(names) {
  while (!names.done) {
    const id = names.byte();
    const content = new Bytes(names.take(names.number()));
    if (id !== FUNCTION_NAMES) continue;
    const count = content.number();
    const entries = [number(count)];
    for (let i = 0; i < count; i++) {
      entries.push(number(content.number()), vector(encodeText(nameInBlood(content.text()))));
    }
    return section(FUNCTION_NAMES, entries);
  }
  return new Uint8Array(0);
}

/**
 * The name in Blood of the function that has `symbol` in the program: `blood$<label>$<hash>`, where the label is the
 * package, `_`, the whole name, and for one of several versions of the function `_` and another hash.
 * @param {string} symbol
 */
export function nameInBlood(symbol) {
  const label = /^blood\$(.+)\$[0-9a-f]{32}$/.exec(symbol)?.[1];
  if (!label) return symbol;
  const whole = label.length === MAX_LABEL ? label.replace(/_[0-9a-f]*$/, "") : label;
  // The name starts with the package's too.
  return whole.replace(/^(.+?)_(?=\1(\.|$))/, "");
}

/** Reads a wasm module from front to back. */
class Bytes {
  #bytes;
  at = 0;

  /** @param {Uint8Array} bytes */
  constructor(bytes) {
    this.#bytes = bytes;
  }

  get done() {
    return this.at >= this.#bytes.length;
  }

  byte() {
    return this.#bytes[this.at++];
  }

  /** An unsigned integer, seven bits to a byte. */
  number() {
    let value = 0;
    for (let shift = 0; ; shift += 7) {
      const byte = this.byte();
      value += (byte & 127) * 2 ** shift;
      if (byte < 128) return value;
    }
  }

  /** @param {number} length */
  take(length) {
    this.at += length;
    return this.since(this.at - length);
  }

  text() {
    const bytes = this.take(this.number());
    return decodeText(bytes, 0, bytes.length);
  }

  /** @param {number} start */
  since(start) {
    return this.#bytes.subarray(start, this.at);
  }
}

/** @param {number} value */
function number(value) {
  const bytes = [];
  for (; value >= 128; value = Math.floor(value / 128)) bytes.push((value % 128) + 128);
  return Uint8Array.from([...bytes, value]);
}

/** @param {Uint8Array} bytes */
function vector(bytes) {
  return Buffer.concat([number(bytes.length), bytes]);
}

/**
 * @param {number} id
 * @param {Uint8Array[]} parts
 */
function section(id, parts) {
  return Buffer.concat([Uint8Array.of(id), vector(Buffer.concat(parts))]);
}
