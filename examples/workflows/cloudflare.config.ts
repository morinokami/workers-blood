import { bindings, defineConfig, exports, triggers } from "cf/config";

export default defineConfig({
  worker: {
    name: "workflows-example",
    compatibilityDate: "2026-12-17",
    entrypoint: "build/index.js",
    env: { MAIL: bindings.sendEmail(), READERS: bindings.kv() },
    exports: { Signup: exports.workflow({ name: "signups" }) },
    triggers: [triggers.email({ addresses: ["leave@example.com"] })],
  },
});
