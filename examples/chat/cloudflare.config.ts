import { defineConfig, exports } from "cf/config";

export default defineConfig({
  worker: {
    name: "chat-example",
    compatibilityDate: "2026-12-17",
    entrypoint: "build/index.js",
    exports: { Room: exports.durableObject({ storage: "sqlite" }) },
  },
});
