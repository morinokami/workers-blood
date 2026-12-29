import { bindings, defineConfig, triggers } from "cf/config";

export default defineConfig({
  worker: {
    name: "queues-example",
    compatibilityDate: "2026-12-17",
    entrypoint: "build/index.js",
    // Without this, Cloudflare doesn't keep the log of the orders that fail.
    observability: { enabled: true },
    env: { PARCELS: bindings.kv(), ORDERS: bindings.queue({ name: "orders" }) },
    triggers: [triggers.queue({ name: "orders" })],
  },
});
