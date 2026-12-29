import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, test } from "vite-plus/test";

const CLI = path.resolve("src/cli/index.js");
const folder = mkdtempSync(path.join(tmpdir(), "workers-blood-"));
afterAll(() => rmSync(folder, { recursive: true }));

/** @param {string[]} args */
function run(...args) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [CLI, ...args], {
    cwd: folder,
    encoding: "utf8",
  });
  return { status, stdout, stderr };
}

test("starts a Worker in a new folder", () => {
  const { status, stdout } = run("init", "apps/notes");
  assert.equal(status, 0);
  assert.match(stdout, /\n {2}cd apps\/notes\n {2}npm install\n {2}npm run dev\n/);
  const files = readdirSync(path.join(folder, "apps/notes"), {
    encoding: "utf8",
    recursive: true,
  }).sort();
  const expected = [
    ".gitignore",
    "AGENTS.md",
    "cloudflare.config.ts",
    "package.json",
    "src",
    "src/main.blood",
    "src/package.blood",
    "workspace.blood",
    "wrangler.config.ts",
  ];
  assert.deepEqual(files, expected);
});

test("starts a Worker in the folder where it runs", () => {
  const cwd = path.join(folder, "here");
  mkdirSync(cwd);
  const { stdout } = spawnSync(process.execPath, [CLI, "init", "."], { cwd, encoding: "utf8" });
  assert.equal(
    stdout,
    "There is a Worker in this folder now. To run it:\n\n  npm install\n  npm run dev\n",
  );
  assert.ok(existsSync(path.join(cwd, "src/main.blood")));
});

test("installs the version of the library that it is a part of", () => {
  run("init", "version");
  const { devDependencies } = JSON.parse(
    readFileSync(path.join(folder, "version/package.json"), "utf8"),
  );
  assert.equal(devDependencies["workers-blood"], `^${run("--version").stdout.trim()}`);
});

test("keeps secrets out of Git", () => {
  run("init", "secrets");
  const cwd = path.join(folder, "secrets");
  // In a hook of Git, this is the repository of the hook, and `git init` would change that one.
  delete process.env.GIT_DIR;
  spawnSync("git", ["init", "--quiet"], { cwd });
  const secrets = [".dev.vars", ".dev.vars.staging", ".env", ".env.local"];
  const { stdout } = spawnSync(
    "git",
    ["check-ignore", ...secrets, ".dev.vars.example", ".env.example"],
    { cwd, encoding: "utf8" },
  );
  assert.equal(stdout, `${secrets.join("\n")}\n`);
});

test("makes a name that Cloudflare accepts of the folder's", () => {
  const names = {
    "My  Notes!": "my-notes",
    _: "my-worker",
    ["x".repeat(62) + "-yz"]: "x".repeat(62),
    日本語: "my-worker",
  };
  for (const [name, expected] of Object.entries(names)) {
    assert.equal(run("init", name).status, 0);
    assert.equal(
      JSON.parse(readFileSync(path.join(folder, name, "package.json"), "utf8")).name,
      expected,
    );
    assert.ok(
      readFileSync(path.join(folder, name, "cloudflare.config.ts"), "utf8").includes(
        `name: "${expected}",`,
      ),
    );
  }
});

test("names the Worker of an existing project after the project", () => {
  assert.match(
    run("init", "My Shop/worker").stdout,
    /^There is a Worker in My Shop\/worker now, called my-shop-worker\. /,
  );
  assert.match(
    readFileSync(path.join(folder, "My Shop/worker/cloudflare.config.ts"), "utf8"),
    /name: "my-shop-worker",/,
  );
});

test("prints a command that leads to the folder, whatever its name", () => {
  for (const name of ["plain", "a b", 'it\'s "here"', "$HOME", "`exit 1`", "~me", "-rf"]) {
    const { stdout } = run("init", "--", name);
    const [, command] = /\n {2}(cd .*)\n/.exec(stdout) ?? [];
    const shell = spawnSync("sh", ["-c", `${command} && pwd -P`], {
      cwd: folder,
      encoding: "utf8",
    });
    assert.equal(shell.stdout, `${path.join(realpathSync(folder), name)}\n`, command);
  }
});

test("never overwrites a file", () => {
  mkdirSync(path.join(folder, "taken/src"), { recursive: true });
  writeFileSync(path.join(folder, "taken/README.md"), "mine");
  writeFileSync(path.join(folder, "taken/src/main.blood"), "mine");
  const { status, stderr } = run("init", "taken");
  assert.equal(status, 1);
  assert.match(
    stderr,
    /^workers-blood: this would overwrite taken\/src\/main\.blood: choose another folder\. /,
  );
  const [, page] = /\/blob\/main\/(docs\/.*\.md)\n$/.exec(stderr) ?? [];
  assert.ok(existsSync(`${page}`), stderr);
  assert.equal(readFileSync(path.join(folder, "taken/src/main.blood"), "utf8"), "mine");
  assert.ok(!existsSync(path.join(folder, "taken/package.json")));
  rmSync(path.join(folder, "taken/src/main.blood"));
  assert.equal(run("init", "taken").status, 0);
  assert.equal(readFileSync(path.join(folder, "taken/README.md"), "utf8"), "mine");
});

test("says how it is used", () => {
  assert.match(run().stdout, /^Usage:/);
  assert.match(run("--help").stdout, /^Usage:/);
  /** @type {[string[], RegExp][]} */
  const mistakes = [
    [["init"], /init needs the folder to make/],
    [["bild"], /there is no command called bild\n\nUsage:/],
    [["build", "src", "more"], /more is one argument too many/],
    [["build", "--fast"], /Unknown option '--fast'/],
    [["build", "--stack", "huge"], /--stack takes a whole number of KiB from 16 on, not huge/],
    [["build", "--stack", "8"], /not 8/],
    [["build", "--entry="], /--entry takes the name of a main/],
    [["build", "--dev", "--release"], /--dev is the opposite of --release/],
    [["init", "other", "--release"], /init has no option --release\n\nUsage:/],
    [
      ["build", "elsewhere"],
      /there is no package\.blood in elsewhere: name the folder of your Blood package/,
    ],
    [["init", "apps/notes/package.json"], /E\w+: .*apps\/notes\/package\.json/],
  ];
  for (const [args, message] of mistakes) {
    const { status, stdout, stderr } = run(...args);
    assert.equal(status, 1);
    assert.equal(stdout, "");
    assert.match(stderr, message);
    assert.match(stderr, /^workers-blood: /);
    assert.doesNotMatch(stderr, /\n +at /);
  }
});
