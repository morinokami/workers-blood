import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

/**
 * Writes a file in one step, so that nobody reads half of it, such as another build at the same time. A file that
 * has this content already stays untouched: Wrangler starts over when one changes.
 * @param {string} file
 * @param {string | Uint8Array} content
 * @param {number} [mode]
 */
export function update(file, content, mode) {
  if (existsSync(file) && readFileSync(file).equals(Buffer.from(content))) return;
  const fresh = `${file}.${process.pid}`;
  writeFileSync(fresh, content, { mode });
  renameSync(fresh, file);
}
