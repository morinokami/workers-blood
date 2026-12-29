import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { test } from "vite-plus/test";

/** What `blood` says when it is asked for JSON. */
function blood(/** @type {string[]} */ ...args) {
  const options = {
    cwd: path.join(import.meta.dirname, ".."),
    encoding: /** @type {const} */ ("utf8"),
    maxBuffer: 1e8,
  };
  const { error, status, stdout } = spawnSync("blood", [...args, "--json"], options);
  if (error) throw error;
  // This also has the reason when it fails.
  assert.equal(status, 0, stdout);
  return JSON.parse(stdout);
}

test("uses everything that is public in the program that stands for those of others", () => {
  /** @type {{ sigs: { name: string, kind: string, visibility: string }[] }} */
  const { sigs } = blood("map", "--sig", "workers.*");
  const names = sigs.flatMap(({ name, kind, visibility }) =>
    visibility === "pub" && kind !== "impl" && !name.startsWith("workers.internal.") ? [name] : [],
  );
  assert.ok(names.length > 400);
  const functions = new Set(sigs.flatMap(({ name, kind }) => (kind === "fn" ? [name] : [])));
  const unused = blood("show", "--callers", "--kind", "all", ...names).items.flatMap(
    (/** @type {any} */ { target, callers }) => {
      const inside = (/** @type {{ file: string, kind: string }} */ { file, kind }) =>
        // A test doesn't say which services and failures it expects of a function, so it would take any.
        file.startsWith("test/fixtures/compat/") && !(kind === "test" && functions.has(target));
      return callers.some(inside) ? [] : [target];
    },
  );
  assert.deepEqual(unused, []);
});
