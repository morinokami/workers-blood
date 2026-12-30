// Runs a Worker of this repository in workerd, built by its own configuration: a fixture the way it would be deployed,
// and an example the way `cf dev` does.

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll } from "vite-plus/test";
import { setTimeout } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { convertToWranglerConfig, loadAndParseConfig } from "@cloudflare/config";
import { createTestHarness } from "wrangler";

process.env.WRANGLER_SEND_METRICS = "false";
process.env.CLOUDFLARE_CF_FETCH_ENABLED = "false";

const ROOT = path.resolve(import.meta.dirname, "../..");

/**
 * Starts the Worker for the tests of a file.
 * @param {string} folder the folder of its configuration, from the root of the repository
 * @param {string[]} others the Wrangler configurations of more Workers in that folder
 */
export async function startWorker(folder, ...others) {
  // Wrangler runs the build in the current folder. Vitest runs each file of tests in a process of its own.
  process.chdir(path.join(ROOT, folder));
  const own = existsSync("cloudflare.config.ts")
    ? { config: await readConfiguration() }
    : { configPath: "wrangler.jsonc" };
  const server = createTestHarness({
    workers: [own, ...others.map((configPath) => ({ configPath }))],
  });
  // In a container that is short of memory, workerd says so in the Worker's log.
  const getLogs = server.getLogs.bind(server);
  server.getLogs = () =>
    getLogs().filter(({ message }) => !message.startsWith("cgroup working set"));
  // This includes the build.
  beforeAll(() => server.listen());
  afterAll(() => server.close());
  return server;
}

/** What `cloudflare.config.ts` and `wrangler.config.ts` say, in the form of `wrangler.jsonc`: Wrangler's harness knows no other. */
async function readConfiguration() {
  const { config } = await loadAndParseConfig("cloudflare.config.ts", {
    mode: undefined,
    isPreview: false,
  });
  const { default: wrangler } = await import(pathToFileURL("wrangler.config.ts").href);
  const { assets, ...rest } = convertToWranglerConfig(config);
  // Nobody has installed this library in the example.
  const command = wrangler.build.command.replace(
    "npx --no workers-blood",
    `node ${JSON.stringify(path.join(ROOT, "src/cli/index.js"))}`,
  );
  // A test gets at a workflow through a binding, which the Worker itself doesn't need.
  const workflows = Object.entries(/** @type {Record<string, any>} */ (rest.exports ?? {}))
    .filter(([, { type }]) => type === "workflow")
    .map(([class_name, { name }]) => ({ binding: `TEST_${class_name}`, name, class_name }));
  return {
    ...rest,
    workflows: [...(rest.workflows ?? []), ...workflows],
    build: { command, watch_dir: wrangler.build.watchDir },
    minify: wrangler.minify,
    ...(wrangler.assetsDirectory && { assets: { ...assets, directory: wrangler.assetsDirectory } }),
  };
}

/**
 * Tries until `check` passes, and returns what it returns. When the time is up, this fails as `check` did the last time.
 * A test that waited without a limit would keep the whole run going instead of failing.
 * @template T
 * @param {() => T | Promise<T>} check
 * @param {number} [seconds]
 * @returns {Promise<T>}
 */
export async function eventually(check, seconds = 20) {
  const end = performance.now() + seconds * 1000;
  for (;;) {
    try {
      return await check();
    } catch (error) {
      if (performance.now() > end) throw error;
    }
    await setTimeout(20);
  }
}

/**
 * Has a Durable Object fall asleep, which it only does when it has nothing left to do. On Cloudflare, one that stays
 * awake costs money for as long as it does.
 * @param {any} worker what `getWorker` returns
 * @param {string} namespace its class or binding
 * @param {string} name
 */
export async function putToSleep(worker, namespace, name) {
  const sleeps = worker.evictDurableObject(namespace, { name, webSockets: "hibernate" });
  const late = setTimeout(5000, "it stays awake", { ref: false });
  assert.equal(await Promise.race([sleeps, late]), undefined);
}
