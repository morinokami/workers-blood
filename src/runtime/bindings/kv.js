import { known, streamOf } from "../body.js";
import { isPlain } from "../codec.js";
import { json } from "../json.js";

/** How many keys KV takes at a time. */
const MOST_KEYS = 100;
/** How much their values can have together. */
const MOST_BYTES = 25 * 1024 * 1024;
/** How Cloudflare refuses to hand out several values when one of them isn't UTF-8. */
const NOT_TEXT = /corresponds to a non-text value/;

/** `Kv.Live` in `pkg/workers/kv.blood` calls these. */
export const kv = {
  /**
   * @param {KVNamespace} namespace
   * @param {string} key
   * @param {number} [cacheTtl]
   */
  get(namespace, key, cacheTtl) {
    return namespace.get(key, { type: "arrayBuffer", cacheTtl });
  },

  /**
   * @param {KVNamespace} namespace
   * @param {string} key
   * @param {number} [cacheTtl]
   */
  async getWithMetadata(namespace, key, cacheTtl) {
    const { value, metadata } = await namespace.getWithMetadata(key, {
      type: "arrayBuffer",
      cacheTtl,
    });
    return value && [value, json(metadata)];
  },

  /**
   * The text for each key, or null.
   * @param {KVNamespace} namespace
   * @param {string[]} keys
   * @param {number} [cacheTtl]
   */
  getMany(namespace, keys, cacheTtl) {
    return readMany(keys, (asked) => namespace.get(asked, { type: "text", cacheTtl }));
  },

  /**
   * The text and the metadata for each key, or null.
   * @param {KVNamespace} namespace
   * @param {string[]} keys
   * @param {number} [cacheTtl]
   */
  async getManyWithMetadata(namespace, keys, cacheTtl) {
    const entries = await readMany(keys, (asked) =>
      namespace.getWithMetadata(asked, { type: "text", cacheTtl }),
    );
    return entries.flatMap((entry) =>
      typeof entry?.value === "string" ? [entry.value, json(entry.metadata)] : [null],
    );
  },

  /**
   * @param {KVNamespace} namespace
   * @param {string} key
   * @param {number} [cacheTtl]
   */
  async getStream(namespace, key, cacheTtl) {
    const body = await namespace.get(key, { type: "stream", cacheTtl });
    if (body) known.add(body);
    return body;
  },

  /**
   * @param {KVNamespace} namespace
   * @param {string} key
   * @param {Uint8Array | import("../body.js").BodySource} value
   * @param {number} [expirationTtl]
   * @param {Date} [expiresAt]
   * @param {unknown} [metadata]
   */
  async put(namespace, key, value, expirationTtl, expiresAt, metadata) {
    checkMetadata(metadata);
    await namespace.put(key, value instanceof Uint8Array ? value : (streamOf(value) ?? ""), {
      expirationTtl,
      expiration: expiresAt && Math.floor(expiresAt.getTime() / 1000),
      metadata,
    });
  },

  /**
   * @param {KVNamespace} namespace
   * @param {string} key
   */
  delete(namespace, key) {
    return namespace.delete(key);
  },

  /**
   * @param {KVNamespace} namespace
   * @param {string} prefix
   * @param {number} [limit]
   * @param {string} [cursor]
   */
  async list(namespace, prefix, limit, cursor) {
    const page = await namespace.list({ prefix, limit, cursor });
    return [
      page.list_complete ? undefined : page.cursor,
      page.keys.length,
      ...page.keys.flatMap(({ name, expiration, metadata }) => [
        name,
        expiration && expiration * 1000,
        json(metadata),
      ]),
    ];
  },
};

/**
 * Reads all of the keys at the same time, each of them once, and returns what there is for each. KV's answer for several
 * keys doesn't have all of them: workerd leaves out whole numbers such as "42", even when they have a value. So these are
 * read alone from the start, and nobody pays for them twice. What else is missing is read alone afterwards, such as
 * "__proto__", which `cf dev` loses.
 * @param {string[]} keys
 * @param {(asked: any) => Promise<any>} read Takes one key, or a list of them
 */
async function readMany(keys, read) {
  const distinct = [...new Set(keys)];
  const names = distinct.filter((key) => !isIndex(key));
  const parts = [];
  for (let at = 0; at < names.length; at += MOST_KEYS) {
    parts.push(readTogether(names.slice(at, at + MOST_KEYS), read));
  }
  const answer = Promise.all(parts).then((maps) => new Map(maps.flatMap((map) => [...map])));
  const values = new Map();
  await Promise.all(
    distinct.map(async (key) => {
      const found = isIndex(key) ? undefined : await answer;
      values.set(key, found?.has(key) ? found.get(key) : await read(key));
    }),
  );
  return keys.map((key) => values.get(key));
}

/**
 * What KV has for these keys. When one of the values isn't UTF-8, `cf dev` hands it out with U+FFFD. Cloudflare only does
 * that for a key alone, and refuses several. So each of them is read alone then, with the limit that KV has for their
 * size: without it, they could fill the memory.
 * @param {string[]} keys
 * @param {(asked: any) => Promise<any>} read
 * @returns {Promise<Map<string, any>>}
 */
async function readTogether(keys, read) {
  try {
    return await read(keys);
  } catch (error) {
    if (!NOT_TEXT.test(String(error))) throw error;
  }
  let size = 0;
  const entries = keys.map(async (key) => {
    const entry = await read(key);
    // These are characters. KV counts bytes, which are as many or more.
    size += (entry?.value ?? entry)?.length ?? 0;
    if (size > MOST_BYTES) {
      throw new Error("KV GET_BULK failed: 413 Total size of request exceeds the limit of 25MB");
    }
    return /** @type {const} */ ([key, entry]);
  });
  return new Map(await Promise.all(entries));
}

/** Whether JavaScript takes `key` for a place in a list. The largest is 2^32 - 2. @param {string} key */
const isIndex = (key) => String(Number(key) >>> 0) === key && key !== "4294967295";

/**
 * Refuses what KV would hand out as something else: it keeps metadata as JSON, which it reads with JavaScript's
 * numbers.
 * @param {unknown} value
 */
function checkMetadata(value) {
  if (typeof value === "bigint") {
    throw new TypeError("KV would round an integer past 2^53 in the metadata: write it as text");
  }
  if (
    typeof value === "function" ||
    (typeof value === "object" && value && !Array.isArray(value) && !isPlain(value))
  ) {
    throw new TypeError(
      "KV keeps metadata as JSON, which has no bytes, dates or references: write them as text",
    );
  }
  if (typeof value === "object" && value) Object.values(value).forEach(checkMetadata);
}
