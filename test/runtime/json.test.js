import assert from "node:assert/strict";
import { afterEach, test, vi } from "vite-plus/test";
import { json, parseJson } from "../../src/runtime/json.js";

afterEach(() => {
  vi.restoreAllMocks();
});

test("keeps every digit of an integer, in both directions", () => {
  for (const text of [
    "9007199254740993",
    "-9223372036854775808",
    '{"id":18446744073709551615,"tags":[9007199254740993,"1234567890123456"],"n":1.5}',
  ]) {
    assert.equal(json(parseJson(text)), text);
  }
  assert.equal(parseJson("9007199254740993"), 9007199254740993n);
  assert.equal(parseJson("9007199254740991"), 9007199254740991);
});

test("finds a large integer wherever a number can begin", () => {
  // JavaScript would round each of them: the smallest one, and those around the first with 17 digits.
  for (const digits of ["9007199254740993", "9999999999999999", "10000000000000001"]) {
    for (const integer of [digits, `-${digits}`]) {
      for (const text of [
        integer,
        `\r\n\t ${integer}`,
        `[${integer}]`,
        `[ ${integer}, "1" ]`,
        `["1",${integer}]`,
        `["1",\n  ${integer}\n]`,
        `{"id":${integer}}`,
        `{"id" : ${integer}}`,
      ]) {
        assert.equal(json(parseJson(text)), text.replaceAll(/\s/g, ""));
      }
    }
  }
});

test("goes through the values only when there can be a large integer", () => {
  const parse = vi.spyOn(JSON, "parse");
  const stringify = vi.spyOn(JSON, "stringify");
  for (const text of [
    '{"1234567890123456789":"1234567890123456789"}',
    "[0.8444218515250481,-1.2345678901234568e+26]",
    '{"at":1767225600000000}',
  ]) {
    assert.equal(json(parseJson(text)), text);
  }
  for (const [, eachValue] of [...parse.mock.calls, ...stringify.mock.calls])
    assert.equal(eachValue, undefined);
  assert.equal(parse.mock.calls.length + stringify.mock.calls.length, 6);
});

test("leaves other numbers to JavaScript", () => {
  assert.equal(parseJson("0.1234567890123456789"), 0.12345678901234568);
  assert.equal(parseJson("12345678901234567e10"), 1.2345678901234568e26);
  assert.deepEqual(parseJson('{"id":1234567890123456789,"x":1e400}'), {
    id: 1234567890123456789n,
    x: Infinity,
  });
});

test("doesn't pass a number for an integer that it may not have been", () => {
  assert.equal(
    json([2 ** 53 - 1, 2 ** 53, -(2 ** 60), 1e21]),
    "[9007199254740991,9.007199254740992e+15,-1.152921504606847e+18,1e+21]",
  );
  assert.equal(
    json({ id: 2n ** 60n, size: 2 ** 60 }),
    '{"id":1152921504606846976,"size":1.152921504606847e+18}',
  );
  assert.equal(json(2 ** 53), "9.007199254740992e+15");
  assert.equal(json({ size: 2 ** 60 }), '{"size":1.152921504606847e+18}');
  assert.equal(
    json({ 1234567890123456: "1234567890123456", n: 1.5 }),
    '{"1234567890123456":"1234567890123456","n":1.5}',
  );
});

test("treats __proto__ as an ordinary key", () => {
  for (const text of [
    '{"__proto__":{"admin":true}}',
    '{"__proto__":{"admin":true},"id":9007199254740993}',
  ]) {
    const value = parseJson(text);
    assert.deepEqual(Object.keys(value)[0], "__proto__");
    assert.equal(value.admin, undefined);
    assert.equal(json(value), text);
  }
});

test("has no text for what isn't there", () => {
  assert.equal(json(undefined), undefined);
  assert.equal(json(null), undefined);
  assert.equal(
    json(() => {}),
    undefined,
  );
  assert.equal(json([undefined, NaN]), "[null,null]");
  const circle = { id: 1n };
  assert.throws(() => json(Object.assign(circle, { circle })), /circular/);
});
