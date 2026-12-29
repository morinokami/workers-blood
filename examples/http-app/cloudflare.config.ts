import { bindings, defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "http-app-example",
    compatibilityDate: "2026-12-17",
    entrypoint: "build/index.js",
    env: { NOTES: bindings.kv() },
  },
});
