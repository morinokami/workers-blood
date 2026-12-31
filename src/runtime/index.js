// The JavaScript half of a Worker written in Blood. `workers-blood build` writes a module that imports
// this and the compiled program.

import { DurableObject, tracing, WorkerEntrypoint, WorkflowEntrypoint } from "cloudflare:workers";
import { Event } from "./event.js";
import { call } from "./events/call.js";
import { email } from "./events/email.js";
import { fetch } from "./events/fetch.js";
import { queue } from "./events/queue.js";
import { tail } from "./events/tail.js";
import { endSockets, socketEvents } from "./events/websocket.js";
import { run } from "./events/workflow.js";
import { Pool } from "./instance.js";

/** What takes each kind of event, given what a handler in JavaScript gets. */
const receive = {
  email,
  fetch,
  queue,
  run,
  tail,

  /** @type {Receive<[ScheduledController]>} */
  scheduled: (pool, scope, { cron, scheduledTime }) =>
    pool.run(new Event("scheduled", scope, [cron, scheduledTime])),

  /** Not all that calls an alarm says anything about it. @type {Receive<[AlarmInvocationInfo | undefined]>} */
  alarm: (pool, scope, info) =>
    pool.run(new Event("alarm", scope, [info?.retryCount ?? 0, info?.scheduledTime])),

  /** @type {Receive<[]>} */
  start(pool, scope) {
    const event = new Event("start", scope);
    event.limit("`on_start` took 30 seconds");
    return pool.run(event);
  },

  ...socketEvents,
};

/**
 * @template {unknown[]} Subject
 * @typedef {(pool: Pool, scope: import("./event.js").Scope, ...subject: Subject) => unknown} Receive
 */

const BASES = {
  durableObject: DurableObject,
  entrypoint: WorkerEntrypoint,
  workflow: WorkflowEntrypoint,
};

/**
 * What the program handles, as `workers-blood build` found out by running its `main`.
 * @typedef {{ handlers: string[], methods: string[] }} Handled
 * @typedef {Handled & { kind: keyof typeof BASES }} DescribedClass
 * @typedef {Handled & { classes: Record<string, DescribedClass> }} DescribedWorker
 */

/**
 * @param {WebAssembly.Module} module
 * @param {DescribedWorker} description
 */
export function createWorker(module, { handlers, methods, classes }) {
  const pool = new Pool(module, tracing);
  return {
    // Only a class can have methods.
    default:
      methods.length > 0
        ? defineClass(pool, "", { kind: "entrypoint", handlers, methods })
        : defineHandlers(pool, handlers),
    classes: Object.fromEntries(
      Object.entries(classes).map(([name, description]) => [
        name,
        defineClass(pool, name, description),
      ]),
    ),
  };
}

/**
 * @param {Pool} pool
 * @param {string[]} handlers
 */
function defineHandlers(pool, handlers) {
  /** @param {string} name */
  const handler =
    (name) =>
    (/** @type {unknown} */ subject, /** @type {unknown} */ env, /** @type {unknown} */ ctx) =>
      receiverOf(name)(pool, { owner: "", env, ctx }, subject);
  return Object.fromEntries(handlers.map((name) => [name, handler(name)]));
}

/**
 * @param {Pool} pool
 * @param {string} owner
 * @param {DescribedClass} description
 */
function defineClass(pool, owner, { kind, handlers, methods }) {
  const Base = /** @type {new (ctx: any, env: any) => any} */ (BASES[kind]);
  const Class = class extends Base {
    /**
     * @param {DurableObjectState} ctx
     * @param {unknown} env
     */
    constructor(ctx, env) {
      super(ctx, env);
      if (handlers.includes("start")) {
        void ctx.blockConcurrencyWhile(async () => receive.start(pool, { owner, env, ctx }));
      }
    }
  };
  Object.defineProperty(Class, "name", { value: owner });

  // Workers RPC and Durable Objects only see what is on the prototype. `start` is only for the constructor.
  for (const name of handlers.filter((name) => name !== "start")) {
    Class.prototype[name] = function (/** @type {unknown[]} */ ...subject) {
      return receiverOf(name)(pool, { owner, env: this.env, ctx: this.ctx }, ...subject);
    };
  }
  for (const name of methods) {
    Class.prototype[name] = function (/** @type {unknown[]} */ ...args) {
      return call(pool, { owner, env: this.env, ctx: this.ctx }, name, args);
    };
  }
  if (kind === "durableObject") endSockets(Class.prototype);
  return Class;
}

/** @param {string} name */
function receiverOf(name) {
  return /** @type {Record<string, Receive<any[]>>} */ (receive)[name];
}
