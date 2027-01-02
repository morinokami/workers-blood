// The way of a user: a package from `npm pack`, a project from `init`, and whatever can be wrong with a program.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeAll, test } from "vite-plus/test";
import { createTestServer } from "@cloudflare/test-server";
import { eventually } from "../workerd/harness.js";

process.env.CF_SEND_TELEMETRY = "false";
process.env.CLOUDFLARE_CF_FETCH_ENABLED = "false";

const ROOT = path.resolve(import.meta.dirname, "../..");
const FOLDER = path.join(ROOT, "test/build");
// Always the same folder, so that Blood remembers what it compiled the last time.
const PROJECT = path.join(FOLDER, "My Project");
// Where pnpm has it. The packages that it depends on are next to it.
const WRANGLER = realpathSync(path.join(ROOT, "node_modules/wrangler"));

// Workers on a computer find each other by name, through this folder. With one of its own, no test gets to a Worker that
// has the same name and happens to run.
process.env.CLOUDFLARE_DEV_REGISTRY_PATH = path.join(FOLDER, "registry");

/**
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd?: string, env?: Record<string, string> }} [options]
 */
function run(command, args, { cwd = PROJECT, env } = {}) {
  const { status, stdout, stderr, error } = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
  if (error) throw error;
  return { status, stdout, stderr };
}

/**
 * @param {string[]} args
 * @param {Record<string, string>} [env]
 */
const build = (args, env) => run("npx", ["--offline", "workers-blood", "build", ...args], { env });

/** @param {string} source */
const setMain = (source) => writeFileSync(path.join(PROJECT, "src/main.blood"), source);

/** What `npm pack` made. */
let library = "";

/**
 * A new project, with the library in it.
 * @param {string} folder
 */
function init(folder) {
  assert.equal(
    run(process.execPath, [path.join(ROOT, "src/cli/index.js"), "init", folder], { cwd: ROOT })
      .status,
    0,
  );
  assert.deepEqual(Object.keys(manifestOf(folder).devDependencies), [
    "cf",
    "workers-blood",
    "wrangler",
  ]);
  install(folder);
}

/**
 * Installs the library, and nothing else that the project depends on.
 * @param {string} folder
 */
function install(folder) {
  setManifest(folder, {
    ...manifestOf(folder),
    devDependencies: { "workers-blood": `file:${path.relative(folder, library)}` },
  });
  const installed = run("npm", ["install", "--offline", "--no-audit", "--no-fund"], {
    cwd: folder,
  });
  assert.equal(installed.status, 0, installed.stderr);
}

/** @param {string} folder */
const manifestOf = (folder) => JSON.parse(readFileSync(path.join(folder, "package.json"), "utf8"));

/**
 * @param {string} folder
 * @param {any} manifest
 */
const setManifest = (folder, manifest) =>
  writeFileSync(path.join(folder, "package.json"), JSON.stringify(manifest));

/**
 * Gives projects the tools of Cloudflare that this repository has.
 * @param {string} root where npm installs what the projects need
 * @param {string[]} folders
 */
function addTools(root, ...folders) {
  // `cf` builds with Wrangler when the project itself has it. A link wouldn't do for a package that is around its
  // `node_modules`, because Blood reads no package with a link to a folder in it.
  cpSync(WRANGLER, path.join(root, "node_modules/wrangler"), { recursive: true });
  for (const folder of folders) {
    const { devDependencies, ...rest } = manifestOf(folder);
    setManifest(folder, { ...rest, devDependencies: { ...devDependencies, wrangler: "*" } });
  }
}

/**
 * Builds a project the way `npm run deploy` does, and asks it for these paths.
 * @param {string} folder
 * @param {string[]} paths
 * @returns {Promise<[status: number, text: string][]>}
 */
async function ask(folder, ...paths) {
  const { status, stdout, stderr } = run("npm", ["run", "build"], { cwd: folder });
  assert.equal(status, 0, stdout + stderr);
  const server = createTestServer({ workers: [{ projectDir: folder }] });
  await server.listen();
  try {
    const responses = await Promise.all(paths.map((path) => server.fetch(path)));
    return await Promise.all(
      responses.map(
        async (response) =>
          /** @type {[number, string]} */ ([response.status, await response.text()]),
      ),
    );
  } finally {
    await server.close();
  }
}

/**
 * Runs `cf dev` or `wrangler dev` until the test is over. Returns its address, and a function for what it has printed.
 * @param {import("vite-plus/test").TestContext} t
 * @param {string} cwd
 * @param {"cf" | "wrangler"} tool
 */
async function dev(t, cwd, tool) {
  // Without `--inspector-port`, two servers that start at the same time can want the same port for it.
  const server = spawn(
    path.join(ROOT, "node_modules/.bin", tool),
    ["dev", "--port", "0", "--inspector-port", "0"],
    { cwd },
  );
  t.onTestFinished(() => {
    server.kill();
  });
  let output = "";
  for (const stream of [server.stdout, server.stderr])
    stream.on("data", (data) => (output += data));
  const url = await eventually(() => {
    const ready = /Ready on (http:\S+)/.exec(output);
    assert.ok(ready, output);
    return ready[1];
  }, 60);
  return { url, printed: () => output };
}

/**
 * Changes a file, and waits until a server that runs has built the Worker again.
 * @param {string} file
 * @param {() => string} printed what `dev` returns
 */
async function buildsAfterChange(file, printed) {
  const builds = () => printed().split("built build/worker.wasm").length;
  const before = builds();
  appendFileSync(file, "\n");
  await eventually(() => assert.ok(builds() > before, printed()), 60);
}

beforeAll(() => {
  rmSync(FOLDER, { recursive: true, force: true });
  mkdirSync(FOLDER);
  // This is where the copies of Wrangler in the projects find what it depends on.
  symlinkSync(path.dirname(WRANGLER), path.join(FOLDER, "node_modules"));
  const packed = run("npm", ["pack", "--json", "--pack-destination", FOLDER], { cwd: ROOT });
  const [{ filename, files }] = JSON.parse(packed.stdout);
  const paths = files.map((/** @type {{ path: string }} */ file) => file.path);
  for (const needed of ["templates/default/gitignore", "pkg/workers/host.c"])
    assert.ok(paths.includes(needed), needed);
  // A page and an example can be about tests. Those of the library stay here.
  const tests = paths.filter((/** @type {string} */ file) => /^(?!docs|examples).*test/.test(file));
  assert.deepEqual(tests, []);
  // `files` in package.json goes before .gitignore, and whoever runs an example has its build there, and maybe a secret.
  const ignored = run("git", ["check-ignore", ...paths], { cwd: ROOT });
  assert.equal(ignored.status, 1, ignored.stdout + ignored.stderr);
  library = path.join(FOLDER, filename);
  init(PROJECT);
  addTools(PROJECT, PROJECT);
});

test("passes its own tests", () => {
  const { status, stdout, stderr } = run("blood", ["test"]);
  assert.equal(status, 0, stderr);
  assert.match(stdout + stderr, /passed=1 failed=0/);
});

test("says how to start it when somebody tries `blood run`", () => {
  const { stderr } = run("blood", ["run"], { cwd: path.join(PROJECT, "src") });
  assert.match(
    stderr,
    /^workers: `workers\.Live` only works inside a Worker, which `npm run dev` starts\. /,
  );
});

test("watches only what a new project has", () => {
  // While a file of the list is missing, Wrangler can lose sight of the others.
  for (const file of [
    path.join(PROJECT, "wrangler.config.ts"),
    path.join(ROOT, "test/fixtures/docs/wrangler.jsonc"),
  ]) {
    const [, list] = /watch_?dir"?: (\[.*?\])/i.exec(readFileSync(file, "utf8")) ?? [];
    for (const name of JSON.parse(String(list)))
      assert.ok(existsSync(path.join(PROJECT, name)), name);
  }
});

test("runs in workerd", async () => {
  assert.deepEqual(await ask(PROJECT, "/", "/nothing"), [
    [200, "Hello from Blood!\n"],
    [404, "Not found\n"],
  ]);
});

test("can use the other packages of the library, set up as the guide says", async (t) => {
  const folder = path.join(FOLDER, "packages");
  init(folder);
  addTools(folder, folder);
  cpSync(path.join(ROOT, "test/fixtures/project"), folder, { recursive: true });
  // On a computer that doesn't have the packages yet, Blood downloads them, unless it can't or mustn't.
  const cache = mkdtempSync(path.join(tmpdir(), "workers-blood-"));
  t.onTestFinished(() => rmSync(cache, { recursive: true }));
  const nowhere = "http://127.0.0.1:1";
  /** @type {Record<string, string>[]} */
  const reasons = [{ HTTPS_PROXY: nowhere, https_proxy: nowhere }, { BLOOD_OFFLINE: "1" }];
  for (const reason of reasons) {
    const env = { ...reason, BLOOD_PKG_CACHE: cache };
    const early = run("npx", ["--offline", "workers-blood", "build"], { cwd: folder, env });
    assertFails(early, /\n\nerror: package\.lock: [^]*\n\nRun `blood pkg fetch`\. /);
  }
  const env = { BLOOD_GIT: path.join(cache, "git"), BLOOD_PKG_CACHE: cache };
  const withoutGit = run("npx", ["--offline", "workers-blood", "build"], { cwd: folder, env });
  assertFails(withoutGit, /\n\nerror: package\.lock: [^]*\n\nBlood downloads packages with Git\. /);
  const { stdout, stderr } = run("blood", ["test"], { cwd: folder });
  assert.match(stdout + stderr, /passed=1 failed=0/);
  // `blood lint` goes through all packages of a project, but nobody can change those of the library there.
  const linted = run("blood", ["lint", "workers", "workers.http", "workers.sql"], { cwd: folder });
  assert.match(linted.stdout + linted.stderr, /^ok: 0 lint findings$/m);
  assert.deepEqual(await ask(folder, "/hello/Ada", "/bye"), [
    [200, "Hello, Ada"],
    [404, "Not Found\n"],
  ]);
  // `blood test` also takes the test next to the program, but then there is no Worker.
  const tests = path.join(folder, "src/main_tests.blood");
  const code = readFileSync(tests, "utf8").replace("namespace app\n", "");
  appendFileSync(path.join(folder, "src/main.blood"), code);
  rmSync(tests);
  assertFails(
    run("npx", ["--offline", "workers-blood", "build"], { cwd: folder }),
    /\n\n.* unbound_name: sql\.sqlite\.Memory [^]*\n\nsql\.sqlite is in `test_deps`, .* main_tests\.blood\. .*\n$/,
  );
});

test("compiles for speed of building or for size", () => {
  const size = () => statSync(path.join(PROJECT, "build/worker.wasm")).size;
  const built = String.raw`workers-blood: built build/worker\.wasm \([\d.]+ KiB, [\d.]+ KiB compressed\): fetch\n$`;
  rmSync(path.join(PROJECT, "build"), { recursive: true, force: true });
  const first = build([]);
  assert.equal(first.status, 0);
  assert.match(
    first.stdout,
    new RegExp(`^workers-blood: the first build can take a minute.*\n${built}`),
  );
  const small = size();
  assert.ok(small < 60_000, `${small} bytes`);
  const second = build(["--dev"]);
  assert.match(second.stdout, new RegExp(`^${built}`));
  const large = size();
  assert.ok(large > 2 * small);
  build([], { WRANGLER_COMMAND: "deploy" });
  assert.equal(size(), small);
  build([], { WRANGLER_COMMAND: "dev" });
  assert.equal(size(), large);
  build(["--release"], { WRANGLER_COMMAND: "dev" });
  assert.equal(size(), small);
});

test("leaves files alone that wouldn't change", () => {
  const times = () =>
    ["index.js", "worker.wasm"].map((file) => statSync(path.join(PROJECT, "build", file)).mtimeMs);
  build(["--dev"]);
  const before = times();
  build(["--dev"]);
  assert.deepEqual(times(), before);
});

test("puts the program where it is told to, with the stack it is told to have", async () => {
  const out = path.join(FOLDER, "elsewhere/out");
  const pages = ["256", "512", "128"].map((stack) => {
    const { status, stderr } = build([
      "src",
      "--dev",
      "--out",
      "../elsewhere/out",
      "--stack",
      stack,
    ]);
    assert.equal(status, 0, stderr);
    return initialMemory(out);
  });
  assert.match(
    readFileSync(path.join(out, "index.js"), "utf8"),
    /from "\.\.\/\.\.\/My Project\/node_modules\/workers-blood\/src\/runtime\/index\.js"/,
  );
  const [normal, larger, smaller] = pages;
  assert.deepEqual([larger - normal, normal - smaller], [256 / 64, 128 / 64]);
  // Without the option it is 256 KiB, and not the 1 MiB that Blood would take.
  assert.equal(build(["--dev"]).status, 0);
  assert.equal(initialMemory(path.join(PROJECT, "build")), normal);
});

/**
 * How many pages of 64 KiB the memory of the program in a folder starts with.
 * @param {string} folder
 */
function initialMemory(folder) {
  const module = new /** @type {any} */ (WebAssembly.Module)(
    readFileSync(path.join(folder, "worker.wasm")),
  );
  const none = () => 0;
  const imports = WebAssembly.Module.imports(module).map(({ module, name }) => [module, name]);
  /** @type {any} */
  const object = {};
  for (const [from, name] of imports) (object[from] ??= {})[name] = none;
  return (
    /** @type {any} */ (new WebAssembly.Instance(module, object).exports).memory.buffer.byteLength /
    65536
  );
}

/** @param {string} body of `main`, inside its `provide` */
const main = (body) => `namespace app

fn answer() -> i64 fails { workers.Error } { 42 }

pub fn main() {
    provide { workers.Live } {
        ${body}
    }
}
`;
const HELLO = `workers.on_fetch { _ => workers.Response.text("hello") }`;
const FILES = `provide { std.sys.SystemFs } {
            workers.on_fetch { _ => workers.Response.text(std.sys.Fs.read_text("/etc/hosts") catch { _ => "" }) }
        }`;
const THREADS = `provide { std.tasks.PoolTasks } {
            workers.on_fetch { _ =>
                let _ = try std.tasks.sleep(std.time.millis(1))
                workers.Response.text("slept")
            }
        }`;

/** @type {[what: string, source: string, message: RegExp][]} */
const MISTAKES = [
  [
    "a program that doesn't compile",
    main("workers.on_fetch { _ => 7 }"),
    /^workers-blood: src\/package\.blood doesn't compile\n\n[^]*main\.blood:7:/,
  ],
  [
    "a program that needs files",
    main(FILES),
    /\n\nThe program needs \w+.*, which a Worker doesn't have\. Something in it uses the terminal, files,/,
  ],
  [
    "a program with another namespace",
    main(HELLO).replace("app", "links"),
    /: app\.main\n\nThe entry is the name of the Worker's `main`, .* `entry` in package\.blood\.\n$/,
  ],
  [
    "a program without handlers",
    main(""),
    /`main` handles no event: call `workers\.on_fetch` in it/,
  ],
  ["two handlers for the same event", main(`${HELLO}\n${HELLO}`), /`main` handles fetch twice/],
  [
    "a method that nobody could call",
    main('workers.on_call("then") { _ => try answer() }'),
    /a method can't have the name then, which means something else in JavaScript or to Cloudflare/,
  ],
  [
    "a class with a strange name",
    main('workers.define_durable_object("no-class") { _ => }'),
    /"no-class" can't be the name of a class/,
  ],
  [
    "a program that fails before it handles anything",
    main("assert false"),
    /`main` failed while telling which events it handles: BloodTrap: .* in app\.main\n\nThe `main` of a Worker only says who answers\. /,
  ],
  [
    "a program that fails after it handled something",
    main(`${HELLO}\nassert false`),
    /`main` failed while telling which events it handles: BloodTrap: .* in app\.main\n$/,
  ],
];

for (const [what, source, message] of MISTAKES) {
  test(`says what is wrong with ${what}`, () => {
    setMain(source);
    assertFails(build(["--dev"]), message);
  });
}

/**
 * @param {ReturnType<typeof run>} result of a build
 * @param {RegExp} message
 */
function assertFails({ status, stdout, stderr }, message) {
  assert.equal(status, 1, stdout);
  assert.match(stderr, message);
  assert.match(stderr, /^workers-blood: /);
  assert.doesNotMatch(stderr, /\n +at .*\.js:/);
}

test("says in a line what is wrong with a folder or with a tool", () => {
  setMain(main(HELLO));
  assertFails(
    build(["--dev", "--out", "package.json"]),
    /^workers-blood: EEXIST: .*'package\.json'\n$/,
  );
  assertFails(build(["--dev"], { BLOOD_WASM_LD: "/bin/sh" }), /native link failed/);
  assertFails(
    build(["--dev"], { BLOOD_WASM_LD: "/nowhere/wasm-ld" }),
    /`\/nowhere\/wasm-ld`\) was not found\. Install lld/,
  );
});

test("knows why Blood doesn't find a package that pnpm installed", () => {
  const installed = path.join(PROJECT, "node_modules/workers-blood");
  const store = path.join(PROJECT, "node_modules/.pnpm");
  renameSync(installed, store);
  symlinkSync(store, installed);
  try {
    assertFails(
      build(["--dev"]),
      /With pnpm, set `nodeLinker: hoisted` in pnpm-workspace\.yaml and install again\.\n$/,
    );
  } finally {
    rmSync(installed);
    renameSync(store, installed);
  }
});

test("works in a repository with npm workspaces, set up as the guide says", async (t) => {
  const root = path.join(FOLDER, "monorepo");
  mkdirSync(root);
  writeFileSync(path.join(root, "package.json"), '{ "private": true, "workspaces": ["apps/*"] }');
  const [api, web] = ["api", "web"].map((name) => path.join(root, "apps", name));
  const buildIn = (/** @type {string} */ cwd) =>
    run("npx", ["--offline", "workers-blood", "build"], { cwd });
  for (const folder of [api, web]) init(folder);
  addTools(root, api, web);
  assertFails(
    buildIn(api),
    /\n\nThere is no workers-blood in the node_modules next to workspace\.blood\./,
  );

  cpSync(path.join(ROOT, "test/fixtures/monorepo"), root, { recursive: true });
  for (const folder of [api, web]) {
    rmSync(path.join(folder, "workspace.blood"));
    const manifest = path.join(folder, "src/package.blood");
    writeFileSync(
      manifest,
      readFileSync(manifest, "utf8").replaceAll(/\bapp\b/g, path.basename(folder)),
    );
    const config = path.join(folder, "wrangler.config.ts");
    writeFileSync(
      config,
      readFileSync(config, "utf8").replace('"workspace.blood"', '"../../workspace.blood"'),
    );
  }
  for (const { status, stderr } of [api, web].map(buildIn)) assert.equal(status, 0, stderr);
  const { stdout, stderr } = run("blood", ["test"], { cwd: root });
  assert.match(stdout + stderr, /passed=2 failed=0/);

  const [{ url, printed }] = await Promise.all([api, web].map((folder) => dev(t, folder, "cf")));
  await eventually(async () =>
    assert.equal(await (await fetch(new URL("/tea", url))).text(), "hot"),
  );
  await buildsAfterChange(path.join(root, "workspace.blood"), printed);
});

test("works next to a program that was there before, set up as the guide says", async () => {
  const root = path.join(FOLDER, "existing");
  const worker = path.join(root, "worker");
  mkdirSync(root);
  init(worker);
  addTools(worker, worker);
  rmSync(path.join(worker, "workspace.blood"));
  cpSync(path.join(ROOT, "test/fixtures/existing"), root, { recursive: true });
  const added = run("blood", ["pkg", "add", "../.."], { cwd: path.join(worker, "src") });
  assert.equal(added.status, 0, added.stderr);

  assert.equal(run("blood", ["run"], { cwd: root }).stdout, "Hello from another package!\n");
  const tests = run("blood", ["test"], { cwd: root });
  assert.match(tests.stdout + tests.stderr, /passed=1 failed=0/);
  assert.deepEqual(await ask(worker, "/"), [[200, "Hello from another package!\n"]]);
});

test("works in the package of a program that was there before, set up as the guide says", async () => {
  const folder = path.join(FOLDER, "same-package");
  /** @type {(fixture: string, ...files: string[]) => void} */
  const copy = (fixture, ...files) => {
    for (const file of files)
      cpSync(path.join(ROOT, "test/fixtures", fixture, file), path.join(folder, file));
  };
  mkdirSync(folder);
  setManifest(folder, { type: "module", scripts: { build: "cf build" } });
  install(folder);
  addTools(folder, folder);
  copy("existing", "main.blood", "package.blood");
  copy("same-package", "workspace.blood");
  const added = run(
    "blood",
    ["pkg", "add", "./node_modules/workers-blood/pkg/workers", "--caps", "Clock", "--allow-ffi"],
    { cwd: folder },
  );
  assert.equal(added.status, 0, added.stderr);
  const unchanged = run("npx", ["--offline", "workers-blood", "build", "."], { cwd: folder });
  assertFails(
    unchanged,
    /in main\n\nThe `main` of a Worker only says who answers\. [^]* workers\.on_fetch [^]* `--entry app\.worker\.main`\./,
  );

  copy("same-package", "worker.blood");
  const unknown = run(
    "npx",
    ["--offline", "workers-blood", "build", ".", "--entry", "worker.main"],
    { cwd: folder },
  );
  assertFails(
    unknown,
    /: worker\.main\n\nThe entry is the name of the Worker's `main`, with its namespace, /,
  );
  assert.equal(run("blood", ["run"], { cwd: folder }).stdout, "Hello from another package!\n");
  const { stdout, stderr } = run("blood", ["test"], { cwd: folder });
  assert.match(stdout + stderr, /passed=1 failed=0/);
  copy("same-package", "cloudflare.config.ts", "wrangler.config.ts");
  assert.deepEqual(await ask(folder, "/"), [[200, "Hello from another package!\n"]]);
});

test("tries again after another build took over, and says that the compiler was killed", () => {
  const folder = path.join(FOLDER, "bin");
  mkdirSync(folder);
  const compiler = `#!/bin/sh
echo "$@" >> "$0.log"
[ "$(wc -l < "$0.log")" -eq 2 ] && kill -KILL $$
echo "error: source was superseded by a newer owner (pid 99999999, build)" >&2
exit 1
`;
  writeFileSync(path.join(folder, "blood"), compiler, { mode: 0o755 });
  const { PATH } = process.env;
  assertFails(
    build([], { PATH: `${folder}${path.delimiter}${PATH}` }),
    /\n\nthe compiler was stopped by SIGKILL\n$/,
  );
  // So that it doesn't stop `blood test` or the build of another Worker, and the other way around.
  assert.match(
    readFileSync(path.join(folder, "blood.log"), "utf8"),
    /^build .* --slot (workers-blood-[0-9a-f]{8})\nbuild .* --slot \1\n$/,
  );
});

test("finds the compiler where the installer puts it", () => {
  const folder = path.join(FOLDER, ".blood/bin");
  mkdirSync(folder, { recursive: true });
  writeFileSync(path.join(folder, "blood"), "#!/bin/sh\necho 'error: found' >&2\nexit 1\n", {
    mode: 0o755,
  });
  const args = ["node_modules/workers-blood/src/cli/index.js", "build"];
  assertFails(
    run(process.execPath, args, { env: { PATH: "/usr/bin:/bin", HOME: FOLDER } }),
    /\n\nerror: found\n$/,
  );
  rmSync(path.dirname(folder), { recursive: true });
});

test("says what to do about a package that isn't in package.lock", (t) => {
  const manifest = path.join(PROJECT, "src/package.blood");
  const lock = path.join(PROJECT, "package.lock");
  const original = readFileSync(manifest, "utf8");
  t.onTestFinished(() => {
    writeFileSync(manifest, original);
    rmSync(lock);
  });
  writeFileSync(
    manifest,
    original.replace("deps: [", 'deps: [\n        Dep { name: "csv", source: .Blood }'),
  );
  const message = /\n\nerror: package\.lock: .*csv[^]*\n\nRun `blood pkg lock`\. /;
  assertFails(build(["--dev"]), message);
  writeFileSync(lock, "Lock {\n  deps: []\n}\n");
  assertFails(build(["--dev"]), message);
  writeFileSync(lock, "<<<<<<< HEAD\n");
  assertFails(
    build(["--dev"]),
    /\n\nerror: package\.lock: 1:1: [^]*\n\nDelete package\.lock, and run `blood pkg lock`\. /,
  );
});

test("says which version of Blood the library is made for", (t) => {
  const workspace = path.join(PROJECT, "workspace.blood");
  const original = readFileSync(workspace, "utf8");
  t.onTestFinished(() => writeFileSync(workspace, original));
  const [, needed] = /toolchain: "(.+)"/.exec(original) ?? [];
  // The README shows the same command.
  const hint = String(/curl .*/.exec(readFileSync(path.join(ROOT, "README.md"), "utf8")));
  // Every Blood finds the first too old, and the second doesn't exist yet.
  for (const other of ["0.0.1", "9999.0.0"]) {
    writeFileSync(workspace, original.replace(`${needed}`, other));
    const { status, stderr } = build(["--dev"], { BLOOD_TOOLCHAIN: "", BLOOD_TOOLCHAIN_AUTO: "0" });
    assert.equal(status, 1);
    assert.ok(stderr.includes(other) && stderr.includes(hint), stderr);
  }

  const folder = path.join(FOLDER, "another version");
  mkdirSync(folder);
  const PATH = `${folder}${path.delimiter}${process.env.PATH}`;
  for (const [version, problem, explains] of /** @type {const} */ ([
    ["9999.0.0", "[check] rejected at node_modules/workers-blood/pkg/workers/kv.blood:1:1", true],
    ["9999.0.0", "node_modules/workers-blood/pkg/workers/package.blood: 1:1: unknown field", true],
    ["9999.0.0", "[check] rejected at src/main.blood:1:1", false],
    [needed, "[check] rejected at node_modules/workers-blood/pkg/workers/kv.blood:1:1", false],
    ["0.0.26", "unknown flag '--wasm-stack-size'", true],
  ])) {
    const compiler = `#!/bin/sh
[ "$1" = --version ] && echo "blood ${version} (store vintage #0)" && exit
echo "${problem}" >&2
exit 1
`;
    writeFileSync(path.join(folder, "blood"), compiler, { mode: 0o755 });
    assert.equal(
      build(["--dev"], { PATH }).stderr.includes(hint),
      explains,
      `${version}: ${problem}`,
    );
  }
});

test("warns about threads that aren't there", () => {
  setMain(main(THREADS));
  const { status, stderr } = build(["--dev"]);
  assert.equal(status, 0, stderr);
  assert.match(stderr, /uses std\.tasks\.PoolTasks, but a Worker has no threads/);
});

test("says that the compiler is missing", () => {
  const { status, stderr } = run(
    process.execPath,
    ["node_modules/workers-blood/src/cli/index.js", "build"],
    { env: { PATH: "/usr/bin:/bin", HOME: FOLDER } },
  );
  assert.equal(status, 1);
  assert.match(
    stderr,
    /^workers-blood: the Blood compiler isn't installed, or isn't on your PATH\. This installs it: `curl .* \d+\.\d+\.\d+`\n$/,
  );
});

test("builds for several commands at once", async () => {
  setMain(main(HELLO));
  const builds = ["dev", "deploy", "types"].map((command) =>
    spawn("npx", ["--offline", "workers-blood", "build"], {
      cwd: PROJECT,
      env: { ...process.env, WRANGLER_COMMAND: command },
      stdio: "inherit",
    }),
  );
  const codes = await Promise.all(builds.map((build) => once(build, "exit")));
  assert.deepEqual(codes, [
    [0, null],
    [0, null],
    [0, null],
  ]);
  assert.deepEqual(readdirSync(path.join(PROJECT, "build")), [
    "compiled.wasm",
    "index.js",
    "worker.wasm",
  ]);
});

for (const tool of /** @type {const} */ (["cf", "wrangler"])) {
  test(`answers in \`${tool} dev\`, which builds it again whenever its code or workspace.blood changes`, async (t) => {
    setMain(main(HELLO));
    if (tool === "wrangler")
      cpSync(
        path.join(ROOT, "test/fixtures/docs/wrangler.jsonc"),
        path.join(PROJECT, "wrangler.jsonc"),
      );
    const { url, printed } = await dev(t, PROJECT, tool);
    const says = async () => (await fetch(url)).text();
    assert.equal(await says(), "hello");
    setMain(main("workers.on_fetch { _ => 7 }"));
    await eventually(() => assert.match(printed(), /doesn't compile/), 60);
    setMain(main(HELLO.replace("hello", "hello again")));
    await eventually(async () => assert.equal(await says(), "hello again"), 60);
    await buildsAfterChange(path.join(PROJECT, "workspace.blood"), printed);
  });
}
