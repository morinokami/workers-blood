import { bindings, defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "r2-example",
    compatibilityDate: "2026-12-17",
    entrypoint: "build/index.js",
    env: { FILES: bindings.r2() },
  },
});
