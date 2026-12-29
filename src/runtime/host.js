// The functions that the layers of `pkg/workers` call by name, such as `kv.get`. One that returns several
// things returns them in one flat array, which Blood reads from front to back.

import { cache } from "./bindings/cache.js";
import { log } from "./bindings/console.js";
import { email } from "./bindings/email.js";
import { env } from "./bindings/env.js";
import { durableObjects, fetching } from "./bindings/fetch.js";
import { html } from "./bindings/html.js";
import { kv } from "./bindings/kv.js";
import { queues } from "./bindings/queues.js";
import { r2 } from "./bindings/r2.js";
import { sockets } from "./bindings/sockets.js";
import { sql } from "./bindings/sql.js";
import { storage } from "./bindings/storage.js";
import { websockets } from "./bindings/websockets.js";
import { workflows } from "./bindings/workflows.js";
import { stream } from "./body.js";

export const host = {
  cache,
  console: log,
  durableObjects,
  email,
  env,
  fetch: fetching,
  html,
  kv,
  queues,
  r2,
  sockets,
  sql,
  storage,
  stream,
  websockets,
  workflows,
};
