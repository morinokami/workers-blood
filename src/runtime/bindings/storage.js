import { asBytes } from "../codec.js";
import { json } from "../json.js";
import { Turns } from "../turns.js";

/** @typedef {import("../event.js").Event} Event */

/**
 * Where values are. The storage of classes with SQLite answers at once, and that of older classes with promises.
 * @typedef {object} Values
 * @property {(key: string) => unknown} get
 * @property {(key: string, value: unknown) => unknown} put
 * @property {(key: string) => boolean | Promise<boolean>} delete
 * @property {(options: DurableObjectListOptions) => Entries | Promise<Entries>} list
 * @typedef {Iterable<[string, unknown]>} Entries
 */

/** `Storage.Live` in `pkg/workers/storage.blood` calls these. */
export const storage = {
  /**
   * @param {Event} event
   * @param {string} key
   */
  get(event, key) {
    return then(valuesOf(event).get(key), (value) =>
      value === undefined ? undefined : [encode(value)],
    );
  },

  /**
   * @param {Event} event
   * @param {string} key
   * @param {unknown} value
   */
  put(event, key, value) {
    return valuesOf(event).put(key, value);
  },

  /**
   * @param {Event} event
   * @param {string} prefix
   * @param {string} [start]
   * @param {string} [startAfter]
   * @param {string} [end]
   * @param {number} [limit]
   * @param {boolean} [reverse]
   */
  list(event, prefix, start, startAfter, end, limit, reverse) {
    return then(
      valuesOf(event).list({ prefix, start, startAfter, end, limit, reverse }),
      (values) => {
        const entries = [...values];
        return [entries.length, ...entries.flatMap(([key, value]) => [key, encode(value)])];
      },
    );
  },

  /**
   * @param {Event} event
   * @param {string} key
   */
  delete(event, key) {
    return then(valuesOf(event).delete(key), (existed) => [existed]);
  },

  /** @param {Event} event */
  deleteAll(event) {
    return placeOf(event).deleteAll();
  },

  /** @param {Event} event */
  async alarm(event) {
    return [await placeOf(event).getAlarm()];
  },

  /**
   * @param {Event} event
   * @param {Date} at
   */
  setAlarm(event, at) {
    return placeOf(event).setAlarm(at);
  },

  /** @param {Event} event */
  deleteAlarm(event) {
    return placeOf(event).deleteAlarm();
  },

  /** @param {Event} event */
  async begin(event) {
    const place = storageOf(event);
    const open = transactionsOf(event);
    if (open.length > 0 && !hasSqlite(event)) {
      throw new Error(
        "a transaction inside another one takes a class with SQLite storage, which this one doesn't have",
      );
    }
    const turns = new Turns((callback) =>
      place.transaction((transaction) => {
        // Only a timer that is set in here goes off before the transaction is over.
        const stop = event.limit("a transaction took 30 seconds");
        return callback(transaction).finally(stop);
      }),
    );
    numbers.set(turns, nextNumber());
    // Before the wait, so that it ends with the event even if that is over before it begins.
    open.push(turns);
    try {
      await turns.next();
    } catch (error) {
      open.pop();
      throw error;
    }
  },

  /**
   * Ends the transaction that began last.
   * @param {Event} event
   * @param {boolean} keeps whether what was written in it stays
   */
  async end(event, keeps) {
    const turns = transactionsOf(event).pop();
    if (!turns) throw new Error("there is no transaction to end");
    if (!keeps) return undo(turns);
    turns.reply();
    await turns.next();
  },
};

/** The transactions that an event has open, the innermost one last. @type {WeakMap<Event, Turns[]>} */
const transactions = new WeakMap();

/** The number of each of them. @type {WeakMap<Turns, number>} */
const numbers = new WeakMap();
let lastNumber = 0;

/** Transactions, and everything that Blood starts without waiting for it, have numbers that tell which began first. */
export function nextNumber() {
  return ++lastNumber;
}

/** The number of the innermost transaction that is open, or 0. @param {Event} event */
export function numberOfTransaction(event) {
  const innermost = transactions.get(event)?.at(-1);
  return (innermost && numbers.get(innermost)) ?? 0;
}

/** @param {Event} event */
function transactionsOf(event) {
  const known = transactions.get(event);
  if (known) return known;
  /** @type {Turns[]} */
  const open = [];
  transactions.set(event, open);
  // What a trap or a cancelled event leaves open would keep the object from taking any other event.
  event.atEnd(() => Promise.all(open.map(undo)));
  return open;
}

/**
 * Undoes a transaction by having its callback fail. `rollback()` would refuse that while another one is open inside.
 * @param {Turns} turns
 */
async function undo(turns) {
  // The event may be over before the transaction begins.
  await turns.next();
  turns.fail(new Error("undone"));
  // The transaction fails with that same error.
  await turns.next().catch(() => {});
}

/**
 * @param {Event} event
 * @returns {DurableObjectStorage}
 */
export function storageOf(event) {
  if (!event.ctx.storage) throw new TypeError("only the handlers of a Durable Object have storage");
  return event.ctx.storage;
}

/**
 * The storage, or the transaction that is open. Older classes have in it only what goes through its own object.
 * @param {Event} event
 * @returns {DurableObjectStorage}
 */
function placeOf(event) {
  return transactions.get(event)?.at(-1)?.args[0] ?? storageOf(event);
}

/**
 * @param {Event} event
 * @returns {Values}
 */
function valuesOf(event) {
  return hasSqlite(event) ? storageOf(event).kv : placeOf(event);
}

/** Which objects have SQLite. @type {WeakMap<DurableObjectStorage, boolean>} */
const sqlite = new WeakMap();

/** @param {Event} event */
function hasSqlite(event) {
  const place = storageOf(event);
  let has = sqlite.get(place);
  if (has === undefined) {
    try {
      has = place.sql.databaseSize >= 0;
    } catch {
      has = false;
    }
    sqlite.set(place, has);
  }
  return has;
}

/**
 * Goes on with `value`, which may be there already: waiting for it all the same would suspend Blood.
 * @template T, R
 * @param {T | Promise<T>} value
 * @param {(value: T) => R} next
 */
function then(value, next) {
  return value instanceof Promise ? value.then(next) : next(value);
}

/**
 * Bytes, or JSON text.
 * @param {unknown} value
 */
function encode(value) {
  return asBytes(value) ?? json(value) ?? "null";
}
