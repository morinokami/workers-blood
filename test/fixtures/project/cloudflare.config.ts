import { bindings, defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "project",
    compatibilityDate: "2026-12-17",
    entrypoint: "build/index.js",
    env: { DB: bindings.d1() },
  },
});
