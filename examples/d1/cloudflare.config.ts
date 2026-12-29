import { bindings, defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "d1-example",
    compatibilityDate: "2026-12-17",
    entrypoint: "build/index.js",
    env: { NOTES: bindings.d1({ id: "00000000000000000000000000000000" }) },
  },
});
