import { defineConfig } from "vite-plus";

export default defineConfig({
  fmt: {},
  lint: {
    options: { typeAware: true, typeCheck: true, denyWarnings: true },
    jsPlugins: [{ name: "vite-plus", specifier: "vite-plus/oxlint-plugin" }],
    rules: { "vite-plus/prefer-vite-plus-imports": "error" },
    overrides: [
      {
        // A new project has imports that are only of use later.
        files: ["{templates,test/fixtures}/**/cloudflare.config.ts"],
        rules: { "no-unused-vars": "off" },
      },
    ],
  },
  test: {
    // Many tests build a Worker. On a busy machine that never built the library, that took almost two minutes.
    testTimeout: 300_000,
    hookTimeout: 300_000,
  },
});
