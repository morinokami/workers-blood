// The settings that the pages show, each in a Worker of its own.
import { bindings, defineConfig, exports, triggers } from "cf/config";

const worker = { name: "my-worker", compatibilityDate: "2026-12-17", entrypoint: "build/index.js" };

export const classes = defineConfig({
  worker: {
    ...worker,
    exports: { Counter: exports.durableObject({ storage: "sqlite" }) },
  },
});

export const callers = defineConfig({
  worker: {
    ...worker,
    env: { MATH: bindings.worker({ worker: "math" }) },
  },
});

export const neighbours = defineConfig({
  worker: {
    ...worker,
    env: { COUNTERS: bindings.durableObject({ worker: "counters", exportName: "Counter" }) },
  },
});

export const databases = defineConfig({
  worker: {
    ...worker,
    env: { DB: bindings.hyperdrive({ id: "00000000000000000000000000000000" }) },
  },
});

export const email = defineConfig({
  worker: {
    ...worker,
    env: { MAIL: bindings.sendEmail() },
    triggers: [triggers.email({ addresses: ["*@example.com"] })],
  },
});

export const javascript = defineConfig({
  worker: {
    ...worker,
    env: { AI: bindings.ai({ dev: { remote: true } }) },
  },
});

export const kv = defineConfig({
  worker: {
    ...worker,
    env: { NOTES: bindings.kv() },
  },
});

export const platform = defineConfig({
  worker: {
    ...worker,
    env: { GREETING: bindings.text("hi"), LIMITS: bindings.json({ size: 3 }) },
  },
});

export const r2 = defineConfig({
  worker: {
    ...worker,
    env: { FILES: bindings.r2() },
  },
});

export const requests = defineConfig({
  worker: {
    ...worker,
    env: { ASSETS: bindings.assets() },
    assets: { runWorkerFirst: true },
  },
});

export const sql = defineConfig({
  worker: {
    ...worker,
    env: { NOTES: bindings.d1({ id: "00000000000000000000000000000000" }) },
  },
});

export const websockets = defineConfig({
  worker: {
    ...worker,
    exports: { Room: exports.durableObject({ storage: "sqlite" }) },
  },
});

export const workflows = defineConfig({
  worker: {
    ...worker,
    env: { MAIL: bindings.sendEmail() },
    exports: { Signup: exports.workflow({ name: "signups" }) },
  },
});

export const reports = defineConfig({
  worker: {
    ...worker,
    exports: { Report: exports.workflow({ name: "reports", schedules: ["0 6 * * *"] }) },
  },
});

export const starters = defineConfig({
  worker: {
    ...worker,
    env: {
      SIGNUPS: bindings.workflow({ name: "signups", worker: "newsletter", exportName: "Signup" }),
    },
  },
});
