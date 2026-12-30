import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
  worker: {
    name: "fetch",
    compatibilityDate: "2026-12-17",
    entrypoint: "build/index.js",
    env: {
      GREETING: bindings.text("hi"),
      LIMITS: bindings.json({ size: 3 }),
      NOTES: bindings.kv(),
      API_KEY: bindings.secretsStoreSecret({ storeId: "0123456789abcdef", secretName: "api-key" }),
      DB: bindings.hyperdrive({
        id: "0123456789abcdef",
        dev: { connectionString: "postgres://ada:l@localhost:5432/shop" },
      }),
      UPSTREAM: bindings.worker({ worker: "upstream" }),
    },
    exports: { Leaver: exports.durableObject({ storage: "sqlite" }) },
    tailConsumers: [{ worker: "listener" }],
  },
});
