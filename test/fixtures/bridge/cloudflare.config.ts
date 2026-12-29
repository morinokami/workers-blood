import { bindings, defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "bridge",
    compatibilityDate: "2026-12-17",
    entrypoint: "build/index.js",
    env: {
      CONFIG: bindings.kv(),
      LIMITER: bindings.rateLimit({ namespace: "1", simple: { limit: 3, period: 60 } }),
      VISITS: bindings.analyticsEngineDataset(),
      VERSION: bindings.versionMetadata(),
      ASSETS: bindings.assets(),
      // Workers AI has no local version.
      AI: bindings.worker({ worker: "ai" }),
    },
    assets: { runWorkerFirst: true },
  },
});
