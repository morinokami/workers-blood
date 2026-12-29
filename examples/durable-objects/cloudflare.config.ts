import { defineConfig, exports } from "cf/config";

export default defineConfig({
  worker: {
    name: "durable-objects-example",
    compatibilityDate: "2026-12-17",
    entrypoint: "build/index.js",
    exports: { Counter: exports.durableObject({ storage: "sqlite" }) },
  },
});
