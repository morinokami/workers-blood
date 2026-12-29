import { bindings, defineConfig, exports, triggers } from "cf/config";

export default defineConfig({
  worker: {
    name: "my-worker",
    compatibilityDate: "2026-12-17",
    entrypoint: "build/index.js",
    observability: { enabled: true },
    // The library's pages say what goes in here, such as `NOTES: bindings.kv()`. `exports` and `triggers` go next to
    // `env`. Each of the three can only be there once, because a second one would replace the first.
    env: {},
  },
});
