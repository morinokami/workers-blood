import { defineWranglerConfig } from "wrangler/experimental-config";

export default defineWranglerConfig({
  build: { command: "node ../../../src/cli/index.js build --release", watchDir: "src" },
  assetsDirectory: "public",
});
