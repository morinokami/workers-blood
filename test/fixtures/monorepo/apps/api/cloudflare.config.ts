import { bindings, defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "api",
    compatibilityDate: "2026-12-17",
    entrypoint: "build/index.js",
    env: { WEB: bindings.worker({ worker: "web" }) },
  },
});
