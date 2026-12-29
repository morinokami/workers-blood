import { defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "router-example",
    compatibilityDate: "2026-12-17",
    entrypoint: "build/index.js",
  },
});
