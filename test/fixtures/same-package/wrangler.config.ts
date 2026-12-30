import { defineWranglerConfig } from "wrangler/experimental-config";

export default defineWranglerConfig({
  build: {
    command: "npx --no workers-blood build . --entry hello.worker.main",
    watchDir: ["main.blood", "worker.blood", "package.blood", "workspace.blood"],
  },
  minify: true,
});
