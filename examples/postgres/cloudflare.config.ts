import { bindings, defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "postgres-example",
    compatibilityDate: "2026-12-17",
    entrypoint: "build/index.js",
    // `cf dev` connects to the database that CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_DB names.
    // The ID is for a deployment. `npx cf hyperdrive create --name guestbook` prints it, and takes the address of the
    // database in options such as `--origin-host`.
    env: { DB: bindings.hyperdrive({ id: "00000000000000000000000000000000" }) },
  },
});
