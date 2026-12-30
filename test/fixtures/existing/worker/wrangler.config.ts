import { defineWranglerConfig } from "wrangler/experimental-config";

export default defineWranglerConfig({
  build: {
    command: "npx --no workers-blood build",
    watchDir: ["src", "../main.blood", "../package.blood", "../workspace.blood"],
  },
  minify: true,
});
