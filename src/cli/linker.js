// `blood build` has no option for the size of the stack, and asks `wasm-ld` for 1 MiB. Every request that is being
// handled has a stack of its own, and all of them share the 128 MB of a Worker. So a script around the linker asks
// for a smaller one, after Blood did, which is what counts.

import { spawnSync } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import path from "node:path";
import { update } from "./files.js";

/** The size that Blood asks for. */
const DEFAULT_STACK_KIB = 1024;

const VERSIONS = [23, 22, 21, 20, 19, 18, 17, 16];
const NAMES = [...VERSIONS.map((version) => `wasm-ld-${version}`), "wasm-ld"];
/** Where Blood itself looks, after `PATH`. */
const FOLDERS = [
  "/usr/bin",
  "/bin",
  ...VERSIONS.flatMap((version) => [
    `/usr/lib/llvm-${version}/bin`,
    `/opt/homebrew/opt/lld@${version}/bin`,
    `/usr/local/opt/lld@${version}/bin`,
  ]),
  "/opt/homebrew/opt/lld/bin",
  "/usr/local/opt/lld/bin",
];

/**
 * @param {string} out where the script can go
 * @param {number} stackKiB
 * @returns {Record<string, string>} what to add to the environment of `blood build`
 */
export function linkerWithStack(out, stackKiB) {
  // Without a linker, Blood says best what is missing. A shell script is no program on Windows.
  const linker =
    process.platform === "win32" || stackKiB === DEFAULT_STACK_KIB ? undefined : findLinker();
  if (!linker) return {};
  const version = /LLD (\d+)/.exec(
    spawnSync(linker, ["--version"], { encoding: "utf8" }).stdout,
  )?.[1];
  // Blood takes the version of Clang that the linker's name ends in.
  const script = path.resolve(out, version ? `wasm-ld-${version}` : "wasm-ld");
  update(
    script,
    `#!/bin/sh\nexec '${linker.replaceAll("'", "'\\''")}' "$@" -z stack-size=${stackKiB * 1024}\n`,
    0o755,
  );
  return { BLOOD_WASM_LD: script };
}

function findLinker() {
  const folders = [
    ...(process.env.PATH ?? "").split(path.delimiter).filter((folder) => path.isAbsolute(folder)),
    ...FOLDERS,
  ];
  const own = process.env.BLOOD_WASM_LD;
  for (const name of own ? [own] : NAMES) {
    const places = name.includes("/")
      ? [path.resolve(name)]
      : folders.map((folder) => path.join(folder, name));
    const found = places.find(isProgram);
    if (found) return found;
  }
  return undefined;
}

/** @param {string} file */
function isProgram(file) {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}
