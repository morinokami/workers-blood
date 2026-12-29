import { Event } from "../event.js";
import { json } from "../json.js";

/**
 * Hands over what other Workers did.
 * @param {import("../instance.js").Pool} pool
 * @param {import("../event.js").Scope} scope
 * @param {TraceItem[]} traces
 */
export function tail(pool, scope, traces) {
  return pool.run(new Event("tail", scope, [traces.length, ...traces.flatMap(describeTrace)]));
}

/** @param {TraceItem} trace */
function describeTrace({ scriptName, outcome, eventTimestamp, event, logs, exceptions }) {
  return [
    scriptName,
    outcome,
    eventTimestamp,
    json(event),
    logs.length,
    ...logs.flatMap(({ level, message, timestamp }) => [level, json(message) ?? "[]", timestamp]),
    exceptions.length,
    ...exceptions.flatMap(({ name, message, stack, timestamp }) => [
      name,
      message,
      stack,
      timestamp,
    ]),
  ];
}
