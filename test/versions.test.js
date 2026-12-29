import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "vite-plus/test";

const root = path.join(import.meta.dirname, "..");
const read = (/** @type {string} */ file) => readFileSync(path.join(root, file), "utf8");
const files = (/** @type {string} */ pattern) =>
  globSync(pattern, { cwd: root, exclude: ["**/node_modules/**", "**/build/**"] });

test("has the same version in npm's package and in Blood's", () => {
  const { version } = JSON.parse(read("package.json"));
  const packages = files("pkg/**/package.blood");
  assert.ok(packages.length > 0);
  assert.deepEqual(
    packages.filter((file) => !read(file).includes(`version: "${version}"`)),
    [],
  );
});

test("names the same version of Blood everywhere", () => {
  const toolchain = read("workspace.blood").match(/toolchain: "(.*)"/)?.[1];
  const pattern =
    "{README.md,docs/*.md,.github/workflows/*.yml,{templates,test/fixtures}/**/workspace.blood}";
  const places = files(pattern).flatMap((file) =>
    Array.from(read(file).matchAll(/(?<![\d.])0\.0\.\d+(?!\.?\d)/g), ([version]) => ({
      file,
      version,
    })),
  );
  assert.ok(places.length > 10);
  assert.deepEqual(
    places.filter(({ version }) => version !== toolchain),
    [],
  );
});
