import { bindings, defineConfig, exports, triggers } from "cf/config";

export default defineConfig({
  worker: { name: "hello", compatibilityDate: "2026-12-17", entrypoint: "build/index.js", env: {} },
});
