import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { describe, Listener } from "../../src/cli/describe.js";

/**
 * A program that does nothing, with one import.
 * @param {string} module
 * @param {string} name
 */
function programWith(module, name) {
  const [from, what] = [module, name].map((text) => [text.length, ...Buffer.from(text)]);
  return Uint8Array.from(
    [
      [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0],
      [1, 4, 1, 0x60, 0, 0],
      [2, from.length + what.length + 3, 1, ...from, ...what, 0, 0],
    ].flat(),
  );
}

test("notices that the two halves of the library don't fit together", () => {
  assert.throws(
    () => describe(programWith("workers-blood/0", "call")),
    /the Blood package `workers` is for another version of the npm package `workers-blood` \(workers-blood\/0, not workers-blood\/1\)/,
  );
});

test("names what else a program would need", () => {
  assert.throws(
    () => describe(programWith("env", "read")),
    /the program imports env\.read, which this runtime doesn't have/,
  );
});

/**
 * The first mistake of a Worker that has these.
 * @param {string[]} classes
 * @param {string[]} methods of the last class, or of the Worker itself
 */
function mistakeIn(classes, methods) {
  const listener = new Listener();
  for (const name of classes) listener.isClass("durableObject", name);
  for (const name of methods) listener.is("call", classes.at(-1) ?? "", name);
  return listener.mistake;
}

test("refuses names that can't work", () => {
  assert.equal(
    mistakeIn(["Counter", "Room_2"], ["add", "do_it", "notes.list", "größe"]),
    undefined,
  );
  assert.equal(mistakeIn([], ["id", "name"]), undefined);
  for (const name of [
    "",
    "no-class",
    "2nd",
    "default",
    "await",
    "worker",
    "__proto__",
    "Größe",
    "A;B",
  ]) {
    assert.ok(
      mistakeIn([name], [])?.startsWith(`${JSON.stringify(name)} can't be the name of a class`),
      name,
    );
  }
  const taken = [
    "fetch",
    "connect",
    "dup",
    "then",
    "ctx",
    "env",
    "alarm",
    "scheduled",
    "queue",
    "email",
    "tail",
    "id",
    "name",
  ];
  for (const name of [...taken, "constructor", "toString", "__proto__", "webSocketMessage"]) {
    assert.ok(
      mistakeIn(["Counter"], [name])?.startsWith(
        `a method can't have the name ${name}, which means`,
      ),
      name,
    );
  }
});

test("refuses whatever comes twice", () => {
  assert.equal(
    mistakeIn(["Counter", "Room", "Counter"], []),
    "`main` defines the class Counter twice",
  );
  assert.equal(mistakeIn([], ["add", "add"]), "`main` handles the method add twice");
  assert.equal(
    mistakeIn(["Counter"], ["add", "add"]),
    "`main` handles the method add of Counter twice",
  );
  const listener = new Listener();
  listener.isClass("entrypoint", "Admin");
  for (const owner of ["", "Admin", "Admin"]) listener.is("fetch", owner, "");
  assert.equal(listener.mistake, "`main` handles fetch for Admin twice");
});
