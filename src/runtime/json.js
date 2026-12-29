// JSON that doesn't round. Blood's integers have 64 bits, and a JavaScript number is exact only up to 2^53, so
// an integer past that is a BigInt in JavaScript. A number past 2^53 is one that may have been rounded before.

/** JSON without a long run of digits has no such integer, and `JSON.parse` is much quicker alone. */
const LONG_NUMBER = /\d{16}/;

/**
 * @param {string} text
 * @returns {any}
 */
export function parseJson(text) {
  return LONG_NUMBER.test(text)
    ? JSON.parse(text, /** @type {any} */ (reviveInteger))
    : JSON.parse(text);
}

/**
 * JSON text for Blood, or undefined when there is no value.
 * @param {unknown} value
 * @returns {string | undefined}
 */
export function json(value) {
  if (value === undefined || value === null) return undefined;
  try {
    const text = JSON.stringify(value);
    if (!LONG_NUMBER.test(text)) return text;
  } catch {
    // It has a BigInt, or something else that has no JSON form, about which this throws again.
  }
  return JSON.stringify(value, spellInteger);
}

/**
 * Whether there is an integer in `value` that is past 2^53.
 * @param {unknown} value what `parseJson` returned
 * @returns {boolean}
 */
export function hasBigInt(value) {
  if (typeof value === "object" && value !== null) return Object.values(value).some(hasBigInt);
  return typeof value === "bigint";
}

/**
 * @param {string} _key
 * @param {unknown} value
 * @param {{ source: string }} context how the JSON spells the value
 */
function reviveInteger(_key, value, { source }) {
  return typeof value === "number" && !Number.isSafeInteger(value) && /^-?\d+$/.test(source)
    ? BigInt(source)
    : value;
}

/**
 * With an exponent, Blood takes a number for an `f64`, but for no integer. So nobody gets another integer than was sent.
 * @param {string} _key
 * @param {unknown} value
 */
function spellInteger(_key, value) {
  if (typeof value === "bigint") return rawJson(String(value));
  return Number.isInteger(value) && !Number.isSafeInteger(value)
    ? rawJson(Number(value).toExponential())
    : value;
}

/** Puts `text` in JSON as it is. @type {(text: string) => unknown} */
const rawJson = /** @type {any} */ (JSON).rawJSON;
