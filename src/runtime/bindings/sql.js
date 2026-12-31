import { storageOf } from "./storage.js";

/**
 * Whether the statement's rows are wanted, rather than how many it changed; the statement; its parameters.
 * @typedef {[boolean, string, unknown[]]} Statement
 *
 * What came of it: how many rows it changed, or the names of its columns and its rows.
 * @typedef {number | [string[], unknown[][]]} Outcome
 *
 * @typedef {import("../event.js").Event} Event
 */

/** The layers in `pkg/workers/sql/sql.blood` call these. Of several statements, either all count or none. */
export const sql = {
  /**
   * @param {D1Database} database
   * @param {Statement[]} statements
   * @returns {Promise<Outcome[]>}
   */
  async d1(database, statements) {
    const prepared = statements.map(([, statement, params]) => {
      // JSON, in which they go to the database, has no such numbers, and would make NULL of them.
      if (params.some((param) => param === Infinity || param === -Infinity)) {
        throw new RangeError("D1 can't take an infinite number");
      }
      return database.prepare(statement).bind(...params);
    });
    if (prepared.length === 1) {
      if (!statements[0][0]) return [(await prepared[0].run()).meta.changes];
      // Unlike the objects of a batch, these rows have room for two columns of the same name.
      const [columns, ...rows] = await prepared[0].raw({ columnNames: true });
      return [[columns, withBlobs(rows)]];
    }
    const results = await database.batch(prepared);
    return results.map(({ meta, results }, i) => {
      if (!statements[i][0]) return meta.changes;
      const rows = /** @type {object[]} */ (results);
      return [Object.keys(rows[0] ?? {}), withBlobs(rows.map(Object.values))];
    });
  },

  /**
   * @param {Event} event
   * @param {Statement[]} statements
   * @returns {Outcome[]}
   */
  storage(event, statements) {
    const storage = storageOf(event);
    if (statements.length === 1) return [execute(storage.sql, ...statements[0])];
    return storage.transactionSync(() =>
      statements.map((statement) => execute(storage.sql, ...statement)),
    );
  },
};

/** Statements that set what `changes()` gives. After any other, it can be the number of an earlier one. */
const CHANGES = /^\s*(?:insert|update|delete|replace)\b/i;

/**
 * @param {SqlStorage} database
 * @param {Statement} statement
 * @returns {Outcome}
 */
function execute(database, ...[wantsRows, statement, params]) {
  if (wantsRows) {
    const cursor = database.exec(statement, ...params);
    return [cursor.columnNames, [...cursor.raw()]];
  }
  const before = CHANGES.test(statement) ? undefined : countsOf(database).total;
  database.exec(statement, ...params).toArray();
  const { total, last } = countsOf(database);
  return total === before ? 0 : Number(last);
}

/** How many rows all statements have changed so far, and the last one that could. @param {SqlStorage} database */
function countsOf(database) {
  return database.exec("SELECT total_changes() AS total, changes() AS last").one();
}

/**
 * D1 gives a BLOB as a list of numbers.
 * @param {unknown[][]} rows
 */
function withBlobs(rows) {
  const convert = (/** @type {unknown} */ value) =>
    Array.isArray(value) ? new Uint8Array(value) : value;
  // Most rows have none, and need no copy.
  return rows.map((row) => (row.some(Array.isArray) ? row.map(convert) : row));
}
