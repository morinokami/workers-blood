#!/usr/bin/env node
// Checks the notes of a release against the commits and the docs that they name.
//
//   node check-notes.js <file> <version> [<commit>]
//
// The commit is the one that is released, and the newest one here if you leave it out.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

const REPOSITORY = path.join(import.meta.dirname, "../../../..");
const GITHUB = "https://github.com/morinokami/workers-blood";

const BREAKING = /^\w+(\(.*\))?!:/;
/**
 * What the commits of a section begin with. One with a `!` goes under the first, and so does any other that turned out to
 * break programs.
 */
const SECTIONS = new Map([
  ["Breaking Changes", /^/],
  ["Features", /^feat(\(.*\))?:/],
  ["Bug Fixes", /^fix(\(.*\))?:/],
  ["Performance", /^perf(\(.*\))?:/],
  ["Documentation", /^docs(\(.*\))?:/],
]);

const [file, version, released = "HEAD"] = process.argv.slice(2);
if (!file || !version) throw new Error("check-notes.js needs the file and the version");
const notes = readFileSync(file, "utf8");

/** @param {string[]} args */
const git = (...args) =>
  execFileSync("git", args, { cwd: REPOSITORY, encoding: "utf8", stdio: "pipe" }).trim();

// The version itself can have its tag already.
const tags = ["--tags", "--abbrev=0", "--match=v[0-9]*", `--exclude=v${version}`];
const last = git("describe", ...tags, released);
const commits = git("log", "--format=%H %s", `${last}..${released}`)
  .split("\n")
  .map((line) => ({ hash: line.slice(0, 40), subject: line.slice(41), isNamed: false }));

/** What was taken back again before anybody got it, as `git revert` writes it down. */
const reverted = git("log", "--format=%b", `${last}..${released}`).match(
  /(?<=This reverts commit )[0-9a-f]{40}/g,
);

/** @type {string[]} */
const problems = [];

let section = "";
for (const line of notes.split("\n")) {
  if (line.startsWith("### ")) {
    section = line.slice(4);
    if (!SECTIONS.has(section)) problems.push(`there is no section called "${section}"`);
  }
  const [, hashes] = line.match(/^- ([0-9a-f]{7,40}(?:, [0-9a-f]{7,40})*) /) ?? [];
  if (!hashes) continue;
  for (const [index, hash] of hashes.split(", ").entries()) {
    const commit = commits.find((one) => one.hash.startsWith(hash));
    if (!commit) {
      problems.push(`${hash} isn't between ${last} and ${released}`);
      continue;
    }
    if (commit.isNamed) problems.push(`${hash} is there twice`);
    commit.isNamed = true;
    // The others of a line belong to the first, such as a correction of something new.
    const isRight = index > 0 && !BREAKING.test(commit.subject);
    if (!isRight && !SECTIONS.get(section)?.test(commit.subject)) {
      problems.push(`${hash} is in "${section}", but is called "${commit.subject}"`);
    }
  }
}

for (const [link, ref, target, heading] of notes.matchAll(
  /https:\/\/github\.com\/morinokami\/workers-blood\/blob\/([^/]+)\/([^)#\s]+)(?:#([^)\s]+))?/g,
)) {
  // A link to `main` would show the docs of a later version one day.
  if (ref !== `v${version}`) problems.push(`${link} doesn't lead to v${version}`);
  else if (!git("ls-tree", "--name-only", released, target))
    problems.push(`${link}: there is no such file`);
  else if (heading && !headingsOf(git("show", `${released}:${target}`)).includes(heading)) {
    problems.push(`${link}: there is no such heading`);
  }
}

const toolchain = git("show", `${released}:workspace.blood`).match(/toolchain: "(.*)"/)?.[1];
for (const text of [
  `for Blood ${toolchain}`,
  `workers-blood@${version}`,
  `${GITHUB}/compare/${last}...v${version}`,
]) {
  if (!notes.includes(text)) problems.push(`the notes don't have "${text}"`);
}

const left = commits.filter(({ isNamed }) => !isNamed);
console.log(
  `${commits.length - left.length} of ${commits.length} commits since ${last}. Left out:`,
);
for (const { hash, subject } of left) {
  console.log(`  ${hash.slice(0, 7)} ${subject}`);
  if (reverted?.includes(hash)) continue;
  if (BREAKING.test(subject) || /^(feat|fix|perf)\b/.test(subject)) {
    problems.push(`${hash.slice(0, 7)} is missing: ${subject}`);
  }
}
console.log(problems.length > 0 ? `\nTo correct:\n  ${problems.join("\n  ")}` : "\nAll is right");
if (problems.length > 0) process.exitCode = 1;

/** The headings of a page, as GitHub writes them in a link. @param {string} page */
function headingsOf(page) {
  return Array.from(page.matchAll(/^#+ (.*)$/gm), ([, text]) =>
    text
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]/gu, "")
      .replace(/ /g, "-"),
  );
}
