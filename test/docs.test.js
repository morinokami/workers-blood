import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { globSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "vite-plus/test";
import { pathToFileURL } from "node:url";
import { loadAndParseConfig } from "@cloudflare/config";

const root = path.join(import.meta.dirname, "..");
const read = (/** @type {string} */ file) => readFileSync(path.join(root, file), "utf8");
const files = (/** @type {string} */ pattern) =>
  globSync(pattern, { cwd: root, exclude: ["**/node_modules/**", "**/build/**"] });

/** Lines without their indentation, so that code can be shown on its own. */
const flat = (/** @type {string} */ text) => text.trim().replace(/\n\s*/g, "\n");

const pages = files("{README.md,docs/*.md}");

const folders = "{examples,templates,test/fixtures}";
/** The code that is in use somewhere, by its language. */
const sources = {
  blood: files(`{workspace.blood,${folders}/**/*.blood}`).map((file) => flat(read(file))),
  ts: files(`${folders}/**/*.config.ts`).map((file) => flat(read(file))),
  jsonc: files(`${folders}/**/*.jsonc`).map((file) => flat(read(file))),
};

test("shows only code that is in use somewhere", () => {
  /** @type {string[]} */
  const unused = [];
  for (const page of pages) {
    for (const [language, texts] of Object.entries(sources)) {
      for (const [, code] of read(page).matchAll(
        new RegExp(`^\`\`\`${language}\\n([^]*?)^\`\`\`$`, "gm"),
      )) {
        // A line with only dots stands for code that is left out.
        const parts = code
          .split(/^\s*\/\/ \.\.\.$/m)
          .filter((part) => !texts.some((text) => text.includes(flat(part))));
        unused.push(...parts.map((part) => `${page}:\n${part}`));
      }
    }
  }
  assert.deepEqual(unused, []);
});

test("shows only calls that compile next to those of JavaScript", () => {
  const rows = Array.from(
    read("docs/from-javascript.md").matchAll(/^\| .* \| (.*) \|$/gm),
    ([, cell]) => cell,
  );
  assert.ok(rows.length > 100);
  const calls = rows.flatMap((cell) => Array.from(cell.matchAll(/`([^`]+)`/g), ([, code]) => code));
  const compiles = (/** @type {string} */ part) =>
    sources.blood.some((text) => text.includes(part.trim()));
  assert.deepEqual(
    calls.filter((call) => !call.split("…").every(compiles)),
    [],
  );
});

test("shows settings that can be pasted into a new project", async () => {
  const folder = path.join(root, "test/fixtures/docs/build");
  mkdirSync(folder, { recursive: true });
  const template = read("templates/default/cloudflare.config.ts");
  const block = /^```ts\n(\s*(?:env|exports|triggers): [^]*?)^```$/gm;
  const settings = pages.flatMap((page) =>
    Array.from(read(page).matchAll(block), ([, code]) => code),
  );
  assert.ok(settings.length > 10);
  for (const [index, code] of settings.entries()) {
    const file = path.join(folder, `${index}.config.ts`);
    writeFileSync(
      file,
      template.replace("env: {},", () => code),
    );
    // This fails when Cloudflare's tools wouldn't take it.
    const { config } = await loadAndParseConfig(file, { mode: undefined, isPreview: false });
    const worker = /** @type {any} */ (config).worker;
    // What is indented belongs to a setting, such as the name of a binding.
    for (const [, setting] of code.matchAll(/^(\w+): /gm)) {
      assert.ok(Object.keys(worker[setting] ?? {}).length > 0, code);
    }
  }
});

/** Links to the outside aren't checked. */
const links = pages.flatMap((page) =>
  Array.from(read(page).matchAll(/\]\((?!https?:)([^)#]*)#?([^)]*)\)/g), ([, file, heading]) => ({
    link: `${page}: ${file}${heading && `#${heading}`}`,
    target: file ? path.join(path.dirname(page), file) : page,
    heading,
  })),
);

test("links to pages and files that exist", () => {
  const broken = links.filter(({ target }) => files(target).length === 0);
  assert.deepEqual(
    broken.map(({ link }) => link),
    [],
  );
});

test("links to headings that exist", () => {
  const headings = (/** @type {string} */ page) =>
    Array.from(read(page).matchAll(/^#+ (.*)$/gm), ([, text]) =>
      text
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s_-]/gu, "")
        .replace(/ /g, "-"),
    );
  const broken = links.filter(
    ({ target, heading }) => heading && !headings(target).includes(heading),
  );
  assert.deepEqual(
    broken.map(({ link }) => link),
    [],
  );
});

test("leads only to what is in npm's package", () => {
  // Agents read the pages there, in `node_modules`.
  const { status, stdout, stderr } = spawnSync("npm", ["pack", "--dry-run", "--json"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(status, 0, stderr);
  /** @type {[{ files: { path: string }[] }]} */
  const [{ files: packed }] = JSON.parse(stdout);
  const isMissing = (/** @type {string} */ target) =>
    !packed.some((file) => `${file.path}/`.startsWith(`${target}/`));
  const named = [...pages, "templates/default/AGENTS.md"].flatMap((page) =>
    Array.from(
      read(page).matchAll(/node_modules\/workers-blood\/([\w./-]+)/g),
      ([link, target]) => ({ link: `${page}: ${link}`, target }),
    ),
  );
  assert.ok(named.some(({ target }) => target.startsWith("docs/")));
  assert.deepEqual(
    [...links, ...named].filter(({ target }) => isMissing(target)).map(({ link }) => link),
    [],
  );
});

const examples = files("examples/*/src/package.blood").map((file) => file.split(path.sep)[1]);

test("runs every example", () => {
  const tested = files("test/workerd/example-*.test.js").map((file) =>
    path.basename(file).slice("example-".length, -".test.js".length),
  );
  assert.deepEqual(tested.sort(), examples.sort());
});

test("sets up every example like a new project", async () => {
  const setup = async (/** @type {string} */ folder, /** @type {string} */ library) => {
    const { type, scripts, devDependencies } = JSON.parse(read(`${folder}/package.json`));
    assert.equal(devDependencies["workers-blood"], library, folder);
    const { default: wrangler } = await import(
      pathToFileURL(path.join(root, folder, "wrangler.config.ts")).href
    );
    const { cf, wrangler: version } = devDependencies;
    // The examples share the `workspace.blood` of the repository, so the rest of the list isn't theirs.
    const { command, watchDir } = wrangler.build;
    return {
      type,
      dev: scripts.dev,
      deploy: scripts.deploy,
      cf,
      version,
      command,
      source: [watchDir].flat()[0],
      minify: wrangler.minify,
    };
  };
  // `init` puts the version of the library in place of the star.
  const project = await setup("templates/default", "*");
  for (const example of examples)
    assert.deepEqual(await setup(`examples/${example}`, "file:../.."), project, example);
});
