// `workers-blood init`: starts a Worker from the template.

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import library from "../../package.json" with { type: "json" };
import { UserError } from "./error.js";

const TEMPLATE = path.join(import.meta.dirname, "../../templates/default");

/** @param {string} folder */
export function init(folder) {
  const files = readdirSync(TEMPLATE, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(TEMPLATE, path.join(entry.parentPath, entry.name)));
  // npm leaves a `.gitignore` out of the package that it makes of the library.
  const target = (/** @type {string} */ file) =>
    path.join(folder, file === "gitignore" ? ".gitignore" : file);
  const taken = files.map(target).filter((file) => existsSync(file));
  if (taken.length > 0) {
    throw new UserError(
      `this would overwrite ${taken.join(", ")}: choose another folder. For a project that you already have, see ` +
        "https://github.com/morinokami/workers-blood/blob/main/docs/existing-projects.md",
    );
  }

  const { dir, base } = path.parse(path.resolve(folder));
  // In a project that is there already, the docs call the folder `worker`. Not every one of these Workers can have that
  // name, because a deployment replaces whatever Worker of the account has the same one.
  const name = workerName(base === "worker" ? `${path.basename(dir)}-worker` : base);
  for (const file of files) {
    const to = target(file);
    mkdirSync(path.dirname(to), { recursive: true });
    copyFileSync(path.join(TEMPLATE, file), to);
  }
  for (const file of ["package.json", "cloudflare.config.ts"]) {
    const to = path.join(folder, file);
    const text = readFileSync(to, "utf8").replace("my-worker", name);
    writeFileSync(
      to,
      text.replace('"workers-blood": "*"', `"workers-blood": "^${library.version}"`),
    );
  }
  const isHere = path.relative("", folder) === "";
  // A shell leaves everything between single quotes as it is.
  const place = /^[\w./][\w./~+-]*$/.test(folder)
    ? folder
    : `'${path.resolve(folder).replaceAll("'", "'\\''")}'`;
  const called = name === base ? "" : `, called ${name}`;
  console.log(`There is a Worker in ${isHere ? "this folder" : folder} now${called}. To run it:
${isHere ? "" : `\n  cd ${place}`}
  npm install
  npm run dev`);
}

/**
 * What Cloudflare accepts as the name of a Worker, as close to the folder's name as that allows.
 * @param {string} folder
 */
function workerName(folder) {
  const name = folder
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .slice(0, 63)
    .replaceAll(/^-+|-+$/g, "");
  return name || "my-worker";
}
