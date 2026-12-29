import { bindings, defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "kv-example",
    compatibilityDate: "2026-12-17",
    entrypoint: "build/index.js",
    env: { LINKS: bindings.kv() },
  },
});
