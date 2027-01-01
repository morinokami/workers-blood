// Blood's own way to get a library is from a Git repository. Only then does `blood check` compare the `caps` of a package
// with what its functions use.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, test } from "vite-plus/test";

const ROOT = path.resolve(import.meta.dirname, "../..");
const folder = mkdtempSync(path.join(tmpdir(), "workers-blood-"));
afterAll(() => rmSync(folder, { recursive: true }));

/**
 * @param {string} cwd
 * @param {string} command
 * @param {string[]} args
 */
function run(cwd, command, ...args) {
  // Blood takes the dependencies of a downloaded package only from the internet, unless it is told otherwise. In a hook,
  // Git's variables name the repository of the hook, and `git` would write into that one.
  const env = {
    ...process.env,
    BLOOD_PKG_ALLOW_LOCAL: "1",
    GIT_DIR: undefined,
    GIT_INDEX_FILE: undefined,
  };
  const { status, stdout, stderr } = spawnSync(command, args, { cwd, encoding: "utf8", env });
  assert.equal(status, 0, stdout + stderr);
}

test("has packages that can be dependencies from Git", () => {
  const repository = path.join(folder, "library");
  const places = [`--git-dir=${repository}/.git`, `--work-tree=${ROOT}`];
  const config = [
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "-c",
    "core.hooksPath=/dev/null",
  ];
  run(ROOT, "git", "init", "--quiet", "--initial-branch=main", repository);
  run(ROOT, "git", ...places, "add", ".");
  run(
    ROOT,
    "git",
    ...places,
    ...config,
    "commit",
    "--quiet",
    "--no-gpg-sign",
    "--message=Everything as it is now",
  );

  const project = path.join(folder, "project");
  cpSync(path.join(ROOT, "test/fixtures/project"), project, { recursive: true });
  const edit = (/** @type {string} */ file, /** @type {(text: string) => string} */ change) => {
    const place = path.join(project, file);
    writeFileSync(place, change(readFileSync(place, "utf8")));
  };
  edit("workspace.blood", (text) => text.replaceAll(/\n.*"node_modules.*/g, ""));
  // Such as `workers.sql`, which is in pkg/workers/sql.
  const source = (/** @type {string} */ name) =>
    `source: .Git { url: "file://${repository}", branch: "main", path: "pkg/${name.replace(".", "/")}" }`;
  edit("src/package.blood", (text) =>
    text
      .replaceAll(/name: "(workers.*?)"/g, (dep, name) => `${dep}, ${source(name)}`)
      // A package from Git that hands `allow_ffi` on to `workers` has to have it, too.
      .replaceAll(/(name: "workers\..*) }$/gm, "$1, allow_ffi: true }"),
  );
  run(project, "blood", "pkg", "lock");
  run(project, "blood", "check");
});
