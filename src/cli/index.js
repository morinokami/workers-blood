#!/usr/bin/env node
import { parseArgs } from "node:util";
import library from "../../package.json" with { type: "json" };
import { build } from "./build.js";
import { UserError } from "./error.js";
import { init } from "./init.js";

const USAGE = `Usage:
  workers-blood init <folder>    Starts a Worker written in Blood in a new folder.
  workers-blood build [folder]   Compiles the Blood package in the folder (default: src).
  workers-blood --version        Prints the version of the library.

Options of build:
  --entry <name>   The main of the Worker, such as app.worker.main (default: the entry in package.blood).
  --out <folder>   Where worker.wasm and index.js go (default: build).
  --dev            Compiles quickly instead of making the program small and fast.
                   This is the default under cf dev and wrangler dev.
  --release        The opposite of --dev, and the default everywhere else.
  --stack <KiB>    The size of the stack in the program's memory (default: 256).
`;

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      entry: { type: "string" },
      out: { type: "string" },
      dev: { type: "boolean" },
      release: { type: "boolean" },
      stack: { type: "string" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
  });
  const [command, folder, ...rest] = positionals;
  if (values.version) return console.log(library.version);
  if (values.help || !command) return console.log(USAGE);
  if (rest.length > 0) throw new UserError(`${rest[0]} is one argument too many\n\n${USAGE}`);
  switch (command) {
    case "build": {
      const { entry, out = "build", release, stack = "256" } = values;
      const stackKiB = Number(stack);
      if (!Number.isInteger(stackKiB) || stackKiB < 16) {
        throw new UserError(`--stack takes a whole number of KiB from 16 on, not ${stack}`);
      }
      if (entry === "")
        throw new UserError("--entry takes the name of a main, such as app.worker.main");
      if (values.dev && release)
        throw new UserError("--dev is the opposite of --release: leave one of them out");
      // Wrangler, which `cf` builds with too, says in this variable which command runs the build.
      const dev = values.dev ?? (!release && process.env.WRANGLER_COMMAND === "dev");
      return build({ source: folder ?? "src", entry, out, dev, stackKiB });
    }
    case "init": {
      const [option] = Object.keys(values);
      if (option) throw new UserError(`init has no option --${option}\n\n${USAGE}`);
      if (!folder)
        throw new UserError("init needs the folder to make: workers-blood init my-worker");
      return init(folder);
    }
    default:
      throw new UserError(`there is no command called ${command}\n\n${USAGE}`);
  }
}

try {
  await main();
} catch (error) {
  const { message, code, syscall } = /** @type {NodeJS.ErrnoException} */ (error);
  // Whoever runs this can do something about these: a mistake in the arguments, or a file that can't be written.
  const isClear = error instanceof UserError || syscall || code?.startsWith("ERR_PARSE_ARGS");
  console.error(isClear ? `workers-blood: ${message}` : error);
  process.exitCode = 1;
}
