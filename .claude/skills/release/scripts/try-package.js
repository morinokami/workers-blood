#!/usr/bin/env node
// Makes a project with a package of workers-blood, as the README says, and tests, builds and runs it.
//
//   node try-package.js <package> [--from <version>]
//
// The package is a file from `npm pack`, or a version: one that npm has, or gets in the next minutes. With `--from`, the
// project is one of that older version, and is then updated to the package. Nothing is deployed, and no login is needed.

import { spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";

const REPOSITORY = path.join(import.meta.dirname, "../../../..");
const REGISTRY = "https://registry.npmjs.org/workers-blood";
const MINUTE = 60_000;

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { from: { type: "string" } },
});
const [wanted] = positionals;
if (!wanted) throw new Error("which package? Name a .tgz file, or a version");
const tarball = wanted.endsWith(".tgz") ? path.resolve(wanted) : undefined;
const spec = tarball ?? `workers-blood@${wanted}`;

const env = {
  ...process.env,
  CF_SEND_TELEMETRY: "false",
  WRANGLER_SEND_METRICS: "false",
  CLOUDFLARE_CF_FETCH_ENABLED: "false",
  CI: "1",
  // npm would otherwise use a list of versions that is a few minutes old.
  npm_config_prefer_online: "true",
  npm_config_audit: "false",
  npm_config_fund: "false",
};

/** Runs a program to its end, and returns what it printed. `cf` and Wrangler print to `stderr`. */
function run(/** @type {string} */ cwd, /** @type {string[]} */ ...[command, ...args]) {
  const { status, stdout, stderr, error } = spawnSync(command, args, {
    cwd,
    env,
    encoding: "utf8",
  });
  if (error) throw error;
  if (status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed in ${cwd}:\n${stdout}${stderr}`);
  }
  return { stdout, stderr };
}

/** What a text says at the place of the brackets in the pattern. */
function find(/** @type {string} */ text, /** @type {RegExp} */ pattern) {
  const found = text.match(pattern)?.[1];
  if (found === undefined) throw new Error(`there is no ${pattern} in this text:\n${text}`);
  return found;
}

// This folder stays when something fails, so that one can look into it.
const folder = mkdtempSync(path.join(os.tmpdir(), "release-of-workers-blood-"));
const app = path.join(folder, "app");
let isRight = true;

if (!tarball) await waitForNpm(wanted);
const first = values.from ? `workers-blood@${values.from}` : spec;
run(folder, "npx", "--yes", `--package=${first}`, "workers-blood", "init", "app");
// A version that npm doesn't have yet can't be installed by its number, which `init` writes.
if (values.from || !tarball) run(app, "npm", "install");
if (values.from || tarball) run(app, "npm", "install", "--save-dev", spec);
const { version } = JSON.parse(installed("package.json"));
console.log(`a project ${values.from ? `of ${values.from}, updated to` : "of"} ${version}:`);
if (values.from) updateToolchain();
run(app, "npm", "test");
console.log("  its tests pass");
console.log(`  ${find(run(app, "npm", "run", "build").stderr, /workers-blood: (built .*)/)}`);
console.log(`  cf dev answers: ${await ask()}`);
compareSize();
rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
if (!isRight) process.exitCode = 1;

/** A file of the installed library. */
function installed(/** @type {string} */ file) {
  return readFileSync(path.join(app, "node_modules/workers-blood", file), "utf8");
}

/**
 * Waits until `npm install` can find the version. Who asks for the version itself too early gets a 404, and npm can
 * repeat that for minutes. So this only asks for the list of all versions until then.
 */
async function waitForNpm(/** @type {string} */ version) {
  const end = Date.now() + 15 * MINUTE;
  for (let asked = 0; ; asked++) {
    // npm can also be busy, or the connection break off.
    const response = await fetch(REGISTRY, {
      headers: { accept: "application/vnd.npm.install-v1+json" },
    }).catch(() => undefined);
    /** @type {{ versions?: Record<string, unknown> }} */
    const { versions = {} } = response?.ok ? await response.json() : {};
    if (version in versions) break;
    if (asked === 0) {
      console.log(`npm has no ${version} yet. It can take some minutes, so don't publish it again`);
    }
    if (Date.now() > end) throw new Error(`npm still has no ${version} after 15 minutes`);
    await sleep(MINUTE / 6);
  }
  const response = await fetch(`${REGISTRY}/${version}`);
  const { gitHead, dist } =
    /** @type {{ gitHead: string, dist: { shasum: string, fileCount: number } }} */ (
      await response.json()
    );
  console.log(`npm has ${version} with ${dist.fileCount} files, published at commit ${gitHead}`);

  // `npm publish` takes the folder as it is, also with changes that nobody committed.
  const source = path.join(folder, "source");
  mkdirSync(source);
  run(REPOSITORY, "git", "archive", `--output=${source}.tar`, gitHead);
  run(source, "tar", "-xf", `${source}.tar`);
  const [{ shasum }] = JSON.parse(run(source, "npm", "pack", "--dry-run", "--json").stdout);
  if (shasum === dist.shasum) return console.log("  it is exactly what this commit gives");
  isRight = false;
  console.log(`  the commit gives something else: ${shasum}, and npm has ${dist.shasum}`);
}

/** A newer library can need another version of Blood. Whoever updates has to know that. */
function updateToolchain() {
  const pattern = /toolchain: "(.*)"/;
  const needed = find(installed("templates/default/workspace.blood"), pattern);
  const file = path.join(app, "workspace.blood");
  const workspace = readFileSync(file, "utf8");
  const before = find(workspace, pattern);
  if (before === needed) return;
  writeFileSync(file, workspace.replace(pattern, `toolchain: "${needed}"`));
  console.log(`  toolchain in workspace.blood: ${before} -> ${needed}. The notes have to say so`);
}

/** What the Worker answers under `cf dev`. */
async function ask() {
  const port = await freePort();
  const log = path.join(folder, "dev.log");
  const output = openSync(log, "w");
  const server = spawn("npx", ["cf", "dev", "--port", String(port)], {
    cwd: app,
    env,
    detached: true,
    stdio: ["ignore", output, output],
  });
  // The whole group, because `cf` starts programs of its own.
  const stop = () =>
    server.exitCode === null && process.kill(-(/** @type {number} */ (server.pid)));
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => process.exit(1));
  process.once("exit", stop);
  try {
    const end = Date.now() + MINUTE;
    while (Date.now() < end && server.exitCode === null) {
      await sleep(500);
      const response = await fetch(`http://localhost:${port}/`).catch(() => undefined);
      if (response?.ok) return (await response.text()).trim();
    }
    throw new Error(`cf dev gave no answer: ${log} says why`);
  } finally {
    process.off("exit", stop);
    stop();
  }
}

/** @returns {Promise<number>} */
function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, () => {
      const { port } = /** @type {import("node:net").AddressInfo} */ (server.address());
      server.close(() => resolve(port));
    });
  });
}

/** The README says how large its Worker is. That changes with the JavaScript of the library. */
function compareSize() {
  const readme = readFileSync(path.join(REPOSITORY, "README.md"), "utf8");
  const said = find(readme, /(\d+) KiB when compressed/);
  copyFileSync(
    path.join(REPOSITORY, "test/fixtures/readme/src/main.blood"),
    path.join(app, "src/main.blood"),
  );
  const { stderr } = run(app, "npx", "cf", "deploy", "--dry-run");
  const size = find(stderr, /gzip: ([\d.]+) KiB/);
  const isSame = String(Math.round(Number(size))) === said;
  isRight &&= isSame;
  console.log(
    `the README's Worker has ${size} KiB when compressed, and the README says ${said}` +
      (isSame ? "" : ": correct the README"),
  );
}
