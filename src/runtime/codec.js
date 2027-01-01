// The binary form in which values cross between Blood and JavaScript: one tag byte, then the value.
// `pkg/workers/value.blood` holds the other half; `test/runtime/codec.test.js` and
// `pkg/workers/value_tests.blood` pin the same bytes on both sides.

import { parseJson } from "./json.js";

export const TAG_UNDEFINED = 0;
export const TAG_NULL = 1;
export const TAG_FALSE = 2;
export const TAG_TRUE = 3;
/** A double. */
export const TAG_NUMBER = 4;
/** A signed 64-bit integer that crosses as a BigInt. */
export const TAG_BIGINT = 5;
/** A u32 length, then UTF-8. */
export const TAG_TEXT = 6;
/** A u32 length, then the bytes. */
export const TAG_BYTES = 7;
/** A double: milliseconds since the Unix epoch. */
export const TAG_DATE = 8;
/** A u32 count, then the values. */
export const TAG_LIST = 9;
/** A u32 count, then a key (u32 length, UTF-8) and a value for each entry. */
export const TAG_OBJECT = 10;
/** A u32 index into the instance's reference table. */
export const TAG_REF = 11;
/** Stands for the byte slice passed next to the arguments, so a large body is copied once. */
export const TAG_PAYLOAD = 12;
/** A u32 length, then the JSON text of a value. Only Blood sends it. */
export const TAG_JSON = 13;
/** A u32 length, then the name of a binding, for which the binding goes in. Only Blood sends it. */
export const TAG_BINDING = 14;
/** Like `TAG_REF`, for a body that the call uses up, so that Blood lets go of it. Only Blood sends it. */
export const TAG_BODY = 15;

/** How deeply lists and objects may nest on their way to Blood, whose stack is small. */
export const MAX_DEPTH = 64;

/**
 * How much room there is behind something large. Something small often follows, and would have all of it copied again, to
 * a buffer of twice the size. This is enough for the metadata of a value in KV: up to 1024 bytes, for which `Writer`
 * reserves three times as many.
 */
const ROOM = 4096;
/** What is large enough for that. In a long list, the buffer doubles again and again, and the room along with it. */
const LARGE = 32 * 1024;

/** How large the buffer of a `Writer` is at first. */
const SMALL = 1024;
/** Up to this size it stays for what comes next. An instance that waits for an event would hold on to a larger one. */
const KEPT = 32 * 1024;

/** Up to this many characters, text that is ASCII gets into a buffer sooner one by one than with a TextEncoder. */
const SHORT = 48;

const encoder = new TextEncoder();
// Text that starts with U+FEFF keeps it.
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

/**
 * @param {Uint8Array} bytes
 * @param {number} start
 * @param {number} length
 * @returns {string}
 */
export function decodeText(bytes, start, length) {
  // Names, keys and header fields are short ASCII, for which this beats a TextDecoder call.
  if (length <= 24) {
    let text = "";
    for (let i = start, end = start + length; i < end; i++) {
      const byte = bytes[i];
      if (byte >= 0x80) return decoder.decode(bytes.subarray(start, start + length));
      text += String.fromCharCode(byte);
    }
    return text;
  }
  return decoder.decode(bytes.subarray(start, start + length));
}

/**
 * Sets a property that came from data, for which `__proto__` is an ordinary key.
 * @param {Record<string, unknown>} object
 * @param {string} key
 * @param {unknown} value
 */
function setOwn(object, key, value) {
  if (key === "__proto__") {
    Object.defineProperty(object, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  } else {
    object[key] = value;
  }
}

/**
 * What the tags that carry no value of their own stand for.
 * @typedef {object} Context
 * @property {(id: number) => unknown} ref
 * @property {(id: number) => unknown} body
 * @property {(name: string) => unknown} binding
 */

/** Decodes the values that Blood writes to its memory, for one call after another. */
export class Reader {
  #context;
  /** Blood's memory. @type {Uint8Array} */
  #bytes = new Uint8Array(0);
  /** @type {DataView} */
  #view = new DataView(this.#bytes.buffer);
  #at = 0;
  #payloadStart = 0;
  #payloadEnd = 0;

  /** @param {Context} context */
  constructor(context) {
    this.#context = context;
  }

  /**
   * The values at `start..end`. Everything is copied out of `bytes`, which Blood goes on to reuse.
   * @param {Uint8Array} bytes
   * @param {number} start
   * @param {number} end
   * @param {number} payloadStart where the bytes are that travel next to the values
   * @param {number} payloadEnd
   */
  read(bytes, start, end, payloadStart, payloadEnd) {
    /** @type {unknown[]} */
    const values = [];
    if (start === end) return values;
    // It is the same memory every time, unless it has grown.
    if (bytes !== this.#bytes) {
      this.#bytes = bytes;
      this.#view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    }
    this.#at = start;
    this.#payloadStart = payloadStart;
    this.#payloadEnd = payloadEnd;
    while (this.#at < end) values.push(this.#value());
    if (this.#at !== end) throw new Error("workers-blood: a value from Blood runs past its end");
    return values;
  }

  /** Moves past the next `count` bytes, and returns where they begin. @param {number} count */
  #skip(count) {
    const start = this.#at;
    this.#at = start + count;
    return start;
  }

  #u32() {
    return this.#view.getUint32(this.#skip(4), true);
  }

  #f64() {
    return this.#view.getFloat64(this.#skip(8), true);
  }

  #text() {
    const length = this.#u32();
    return decodeText(this.#bytes, this.#skip(length), length);
  }

  /** @returns {unknown} */
  #value() {
    const tag = this.#bytes[this.#at++];
    switch (tag) {
      case TAG_UNDEFINED:
        return undefined;
      case TAG_NULL:
        return null;
      case TAG_FALSE:
        return false;
      case TAG_TRUE:
        return true;
      case TAG_NUMBER:
        return this.#f64();
      case TAG_BIGINT:
        return this.#view.getBigInt64(this.#skip(8), true);
      case TAG_TEXT:
        return this.#text();
      case TAG_BYTES: {
        const length = this.#u32();
        return this.#bytes.slice(this.#skip(length), this.#at);
      }
      case TAG_DATE:
        return new Date(this.#f64());
      case TAG_LIST: {
        const count = this.#u32();
        const list = [];
        for (let i = 0; i < count; i++) list.push(this.#value());
        return list;
      }
      case TAG_OBJECT: {
        const count = this.#u32();
        /** @type {Record<string, unknown>} */
        const object = {};
        for (let i = 0; i < count; i++) {
          const key = this.#text();
          setOwn(object, key, this.#value());
        }
        return object;
      }
      case TAG_REF:
        return this.#context.ref(this.#u32());
      case TAG_PAYLOAD:
        return this.#bytes.slice(this.#payloadStart, this.#payloadEnd);
      case TAG_JSON:
        return parseJson(this.#text());
      case TAG_BINDING:
        return this.#context.binding(this.#text());
      case TAG_BODY:
        return this.#context.body(this.#u32());
      default:
        throw new Error(`workers-blood: unknown tag ${tag} in a value from Blood`);
    }
  }
}

/** Encodes JavaScript values into a growing buffer, and uses it again for the next ones. */
export class Writer {
  #ref;
  #bytes = new Uint8Array(SMALL);
  #view = new DataView(this.#bytes.buffer);
  #at = 0;

  /** @param {(value: object) => number} ref gives a value that stays in JavaScript a table index */
  constructor(ref) {
    this.#ref = ref;
  }

  /**
   * The bytes of some values, one after another. The next call can overwrite them.
   * @param {unknown[]} values
   */
  write(...values) {
    this.#at = 0;
    for (const value of values) this.#value(value, 0);
    const written = this.#bytes.subarray(0, this.#at);
    if (this.#bytes.length > KEPT) this.#allocate(SMALL);
    return written;
  }

  /** @param {number} size */
  #allocate(size) {
    this.#bytes = new Uint8Array(size);
    this.#view = new DataView(this.#bytes.buffer);
  }

  /** @param {number} extra */
  #reserve(extra) {
    const want = this.#at + extra;
    if (want <= this.#bytes.length) return;
    const room = extra < LARGE ? 0 : ROOM;
    const before = this.#bytes.subarray(0, this.#at);
    this.#allocate(Math.max(want + room, this.#bytes.length * 2));
    this.#bytes.set(before);
  }

  /** @param {number} tag */
  #tag(tag) {
    this.#reserve(1);
    this.#bytes[this.#at++] = tag;
  }

  /** @param {number} value */
  #u32(value) {
    this.#reserve(4);
    this.#view.setUint32(this.#at, value, true);
    this.#at += 4;
  }

  /** @param {number} value */
  #f64(value) {
    this.#reserve(8);
    this.#view.setFloat64(this.#at, value, true);
    this.#at += 8;
  }

  /** @param {string} text */
  #text(text) {
    // UTF-8 takes at most three bytes for each UTF-16 code unit.
    this.#reserve(4 + text.length * 3);
    const start = this.#at + 4;
    const written =
      text.length <= SHORT && putAscii(text, this.#bytes, start)
        ? text.length
        : encoder.encodeInto(text, this.#bytes.subarray(start)).written;
    this.#view.setUint32(this.#at, written, true);
    this.#at = start + written;
  }

  /** @param {Uint8Array} bytes */
  #raw(bytes) {
    this.#u32(bytes.length);
    this.#reserve(bytes.length);
    this.#bytes.set(bytes, this.#at);
    this.#at += bytes.length;
  }

  /**
   * @param {unknown} value
   * @param {number} depth
   */
  #value(value, depth) {
    switch (typeof value) {
      case "undefined":
        return this.#tag(TAG_UNDEFINED);
      case "boolean":
        return this.#tag(value ? TAG_TRUE : TAG_FALSE);
      case "number":
        this.#tag(TAG_NUMBER);
        return this.#f64(value);
      case "bigint":
        if (BigInt.asIntN(64, value) !== value) {
          throw new RangeError(`${value} does not fit in 64 bits`);
        }
        this.#tag(TAG_BIGINT);
        this.#reserve(8);
        this.#view.setBigInt64(this.#at, value, true);
        this.#at += 8;
        return;
      case "string":
        this.#tag(TAG_TEXT);
        return this.#text(value);
      case "function":
        this.#tag(TAG_REF);
        return this.#u32(this.#ref(value));
      case "symbol":
        throw new TypeError("a symbol cannot be passed to Blood");
    }
    if (value === null) return this.#tag(TAG_NULL);
    const object = /** @type {object} */ (value);
    if (Array.isArray(object)) {
      if (depth >= MAX_DEPTH) throw tooDeep();
      this.#tag(TAG_LIST);
      this.#u32(object.length);
      for (const item of object) this.#value(item, depth + 1);
      return;
    }
    const bytes = asBytes(object);
    if (bytes) {
      this.#tag(TAG_BYTES);
      return this.#raw(bytes);
    }
    if (object instanceof Date) {
      this.#tag(TAG_DATE);
      return this.#f64(object.getTime());
    }
    if (isPlain(object)) {
      if (depth >= MAX_DEPTH) throw tooDeep();
      const entries = Object.entries(object);
      this.#tag(TAG_OBJECT);
      this.#u32(entries.length);
      for (const [key, item] of entries) {
        this.#text(key);
        this.#value(item, depth + 1);
      }
      return;
    }
    this.#tag(TAG_REF);
    this.#u32(this.#ref(object));
  }
}

/**
 * Writes `text` to `bytes` if it is ASCII, and returns whether it is.
 * @param {string} text
 * @param {Uint8Array} bytes
 * @param {number} start
 */
function putAscii(text, bytes, start) {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0x80) return false;
    bytes[start + i] = code;
  }
  return true;
}

const tooDeep = () => new RangeError(`a value nests more than ${MAX_DEPTH} levels deep`);

/** @param {object} value */
export function isPlain(value) {
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * The bytes of an ArrayBuffer or of a view on one, or undefined for anything else.
 * @param {unknown} value
 * @returns {Uint8Array | undefined}
 */
export function asBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value))
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return undefined;
}

/**
 * @param {string} text
 * @returns {Uint8Array}
 */
export const encodeText = (text) => encoder.encode(text);

/**
 * The bytes of what JavaScript hands over as text or bytes.
 * @param {unknown} value
 * @returns {Uint8Array}
 */
export function bytesOf(value) {
  const bytes = typeof value === "string" ? encodeText(value) : asBytes(value);
  if (!bytes) throw new TypeError(`expected text or bytes, not ${describe(value)}`);
  return bytes;
}

/**
 * What to call a value in a message.
 * @param {unknown} value
 */
export function describe(value) {
  if (value === undefined || value === null) return String(value);
  if (typeof value !== "object") return `a ${typeof value}`;
  return `a ${value.constructor?.name || "JavaScript object"}`;
}
