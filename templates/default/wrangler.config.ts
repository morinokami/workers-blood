import { defineWranglerConfig } from "wrangler/experimental-config";

// `cf` has Wrangler build the Worker. This file is for the build, and cloudflare.config.ts for all the rest.
export default defineWranglerConfig({
  build: {
    // `--no` keeps npx from downloading some package of this name when `npm install` was forgotten.
    command: "npx --no workers-blood build",
    watchDir: ["src", "workspace.blood"],
  },
  // This makes the JavaScript of the library smaller, which is a part of every Worker.
  minify: true,
});
