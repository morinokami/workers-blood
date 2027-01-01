// `workers-blood build`: compiles a Blood package, and writes the module that is the Worker's entrypoint.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { describe, OTHER_MAIN } from "./describe.js";
import { UserError } from "./error.js";
import { update } from "./files.js";
import { readableNames } from "./names.js";

const RUNTIME = path.join(import.meta.dirname, "../runtime/index.js");
const NEW_WORKSPACE = readFileSync(
  path.join(import.meta.dirname, "../../templates/default/workspace.blood"),
  "utf8",
);
/** The version of Blood that this library is made for. Every version can change the language. */
const [, VERSION] = /toolchain: "(.+)"/.exec(NEW_WORKSPACE) ?? [];
const INSTALL = `curl -fsSL https://blood-lang.org/install.sh | sh -s -- --version ${VERSION}`;

/**
 * @param {{ source: string, entry?: string, out: string, dev: boolean, stackKiB: number }} options
 */
export function build({ source, entry, out, dev, stackKiB }) {
  if (!existsSync(path.join(source, "package.blood"))) {
    throw new UserError(
      `there is no package.blood in ${source}: name the folder of your Blood package, as in ` +
        "`workers-blood build .`",
    );
  }
  mkdirSync(out, { recursive: true });
  // `cf deploy` can build while `cf dev` does. Blood replaces this file in one step, so either of them reads a whole
  // program. It stays, because the other one could still need it.
  const compiled = path.resolve(out, "compiled.wasm");
  if (!existsSync(compiled))
    console.log("workers-blood: the first build can take a minute, the others are quick");
  compile(source, entry, compiled, dev, stackKiB);
  const wasm = readableNames(readFileSync(compiled));
  const description = describe(wasm);
  const runtime = path.relative(out, RUNTIME).split(path.sep).join("/");
  const target = path.join(out, "worker.wasm");
  update(target, wasm);
  update(path.join(out, "index.js"), entryModule(description, runtime));
  const size = `${kilobytes(wasm.length)}, ${kilobytes(gzipSync(wasm).length)} compressed`;
  console.log(
    `workers-blood: built ${target} (${size}): ${summary(description, description.classes)}`,
  );
  if (wasm.includes("std.tasks.PoolTasks")) {
    console.warn(
      "workers-blood: the program uses std.tasks.PoolTasks, but a Worker has no threads: `all` does one thing " +
        "after the other, `race` doesn't race, `with_timeout` never gives up, and `std.tasks.sleep` doesn't sleep",
    );
  }
}

/**
 * @param {string} source
 * @param {string | undefined} entry
 * @param {string} output
 * @param {boolean} dev
 * @param {number} stackKiB
 */
function compile(source, entry, output, dev, stackKiB) {
  const args = [
    "build",
    ...(entry ? [entry] : []),
    "--target",
    "wasm32-unknown-unknown",
    "--symbols",
    // Every request that is being handled has a stack of its own, and all of them share the 128 MB of a Worker. Blood
    // would take 1 MiB for each.
    "--wasm-stack-size",
    String(stackKiB * 1024),
    "-o",
    output,
  ];
  args.push(...(dev ? ["--dev"] : ["--opt", "s", "--lto", "full"]));
  // Blood stops a command when another one starts with the same cache. `cf dev` builds whenever a file changes, and
  // would get in the way of the editor, of `blood test`, and of the repository's other Workers.
  const slot = createHash("sha256").update(path.resolve(source)).digest("hex").slice(0, 8);
  if (!process.env.BLOOD_DB) args.push("--slot", `workers-blood-${slot}`);
  const run = (/** @type {string[]} */ args) =>
    blood(args, { cwd: source, encoding: "utf8", maxBuffer: Infinity });
  for (;;) {
    const { status, signal, stdout, stderr } = run(args);
    if (status === 0) return;
    const report =
      `${stdout}${stderr}${signal ? `the compiler was stopped by ${signal}` : ""}`.trimEnd();
    // Another build took over, which is no reason to fail: this one goes on when that one is done.
    const newer = /^error: .*source was superseded by a newer owner(?: \(pid (\d+))?/m.exec(report);
    if (newer) {
      waitFor(Number(newer[1]));
      continue;
    }
    const manifest = path.join(source, "package.blood");
    const hint = explain(report, readFileSync(manifest, "utf8"), () => run(["--version"]).stdout);
    throw new UserError(`${manifest} doesn't compile\n\n${report}${hint && `\n\n${hint}`}`);
  }
}

/**
 * Runs the compiler.
 * @param {string[]} args
 * @param {import("node:child_process").SpawnSyncOptionsWithStringEncoding} options
 */
function blood(args, options) {
  // The installer puts it into this folder, which may not be on this shell's PATH yet.
  for (const program of ["blood", path.join(homedir(), ".blood/bin/blood")]) {
    const result = spawnSync(program, args, options);
    if (!result.error) return result;
    if (/** @type {NodeJS.ErrnoException} */ (result.error).code !== "ENOENT") throw result.error;
  }
  throw new UserError(
    `the Blood compiler isn't installed, or isn't on your PATH. This installs it: \`${INSTALL}\``,
  );
}

/**
 * Waits until a process ends, or for ten seconds: with `BLOOD_DB` set, it can be a server that `blood run` runs.
 * @param {number} pid
 */
function waitFor(pid) {
  const clock = new Int32Array(new SharedArrayBuffer(4));
  const start = Date.now();
  do Atomics.wait(clock, 0, 0, 50);
  while (isRunning(pid) && Date.now() - start < 10_000);
}

/** @param {number} pid */
function isRunning(pid) {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}

/**
 * Says what to do about the mistakes whose reports don't.
 * @param {string} report
 * @param {string} manifest what is in package.blood
 * @param {() => string} version of the compiler
 */
function explain(report, manifest, version) {
  const refused = /^blood: .* (pins Blood|is not installed)/m.test(report);
  // Another version may not understand the code of the library, or not know an option that `compile` uses.
  const strange = /node_modules\/workers-blood\/\S+\.blood:|^unknown flag /m.test(report);
  if (refused || (strange && !version().startsWith(`blood ${VERSION} `))) {
    return (
      `This version of workers-blood is made for Blood ${VERSION}. workspace.blood has to ask for it ` +
      `(\`toolchain: "${VERSION}"\`), and this installs it as the default: \`${INSTALL}\``
    );
  }
  const missing = new Set(
    Array.from(report.matchAll(/undefined symbol: (\S+)/g), ([, symbol]) => symbol),
  );
  if (missing.size > 0) {
    return (
      `The program needs ${[...missing].join(", ")}, which a Worker doesn't have. ` +
      "Something in it uses the terminal, files, sockets, threads or processes, maybe through a layer of the " +
      `standard library. ${OTHER_MAIN}`
    );
  }
  const [, problem] = /^error: package\.lock: (.+)/m.exec(report) ?? [];
  if (problem?.includes("BLOOD_GIT")) {
    return "Blood downloads packages with Git. Install it, or set BLOOD_GIT to where it is, and build again.";
  }
  if (problem) {
    // Blood often names the command. It doesn't when Git can't download a package, and then `blood pkg lock` isn't the
    // right one, because it could take newer packages.
    const failed = /^(failed to clone |\S*git[: ])/.test(problem);
    const otherwise = failed ? "blood pkg fetch" : "blood pkg lock";
    const [command] = /blood pkg \w+/.exec(problem) ?? [otherwise];
    // `blood pkg lock` refuses a file that isn't valid, such as one with a conflict from a merge.
    const invalid = /^\d+:\d+: |duplicate dep entry/.test(problem);
    // `watchDir` doesn't name package.lock, which isn't there in a new project. While a file of the list is missing,
    // Wrangler can lose sight of the others.
    return (
      `${invalid ? "Delete package.lock, and run" : "Run"} \`${command}\`. A dev server that is running builds again ` +
      "when you save one of the program's files after that."
    );
  }
  // `blood build` loads only what the program depends on, and then stumbles over the tests in the program's files.
  // `blood check` and `blood test` don't, so the report alone is hard to understand.
  const [, onlyForTests = ""] = /\btest_deps:([^]*?)(?:\bdeps:|$)/.exec(manifest) ?? [];
  for (const [, name] of onlyForTests.matchAll(/\bname: "(.+?)"/g)) {
    if (report.includes(`unbound_name: ${name}.`) || report.includes(`unbound_name: ${name} `)) {
      return (
        `${name} is in \`test_deps\`, and Blood builds a Worker without those. Move the tests that use it into a file ` +
        "that Blood leaves out as well, with a name such as main_tests.blood. A package that the Worker itself uses " +
        "belongs in `deps`."
      );
    }
  }
  if (
    /^error: (expected exactly one build entry|package\.blood has no `entry:` field)/m.test(report)
  ) {
    return (
      "The entry is the name of the Worker's `main`, with its namespace, such as `app.worker.main`. It comes from " +
      "`--entry`, or else from `entry` in package.blood."
    );
  }
  if (/node_modules.* is a symbolic link/.test(report)) {
    return (
      "Blood reads no packages through symbolic links, which is how pnpm installs them, and npm those from a folder. " +
      "With pnpm, set `nodeLinker: hoisted` in pnpm-workspace.yaml and install again."
    );
  }
  if (/node_modules\/workers-blood\S* is not a directory inside the checkout/.test(report)) {
    return (
      "There is no workers-blood in the node_modules next to workspace.blood. When npm put it into the one at the root " +
      "of the repository, keep one workspace.blood there, with the folders of all its Workers. pnpm puts it there only " +
      "with `nodeLinker: hoisted` in pnpm-workspace.yaml."
    );
  }
  return "";
}

/**
 * @param {import("./describe.js").DescribedWorker} description
 * @param {string} runtime
 */
function entryModule(description, runtime) {
  const from = runtime.startsWith(".") ? runtime : `./${runtime}`;
  const classes = Object.keys(description.classes);
  return `// Written by \`workers-blood build\`, which writes it again whenever it runs.
import { createWorker } from ${JSON.stringify(from)};
import module from "./worker.wasm";

const worker = createWorker(module, ${JSON.stringify(description, null, "\t")});

export default worker.default;
${classes.length > 0 ? `export const { ${classes.join(", ")} } = worker.classes;\n` : ""}`;
}

/**
 * Such as `fetch, scheduled, Counter { alarm, increment() }`.
 * @param {import("./describe.js").Handled} handled
 * @param {import("./describe.js").DescribedWorker["classes"]} [classes]
 * @returns {string}
 */
function summary({ handlers, methods }, classes = {}) {
  return [
    ...handlers,
    ...methods.map((name) => `${name}()`),
    ...Object.entries(classes).map(([name, handled]) => `${name} { ${summary(handled)} }`),
  ].join(", ");
}

/** @param {number} bytes */
function kilobytes(bytes) {
  return `${(bytes / 1024).toFixed(bytes < 10240 ? 1 : 0)} KiB`;
}
