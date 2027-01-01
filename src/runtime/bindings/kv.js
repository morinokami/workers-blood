import { known, streamOf } from "../body.js";
import { isPlain } from "../codec.js";
import { json } from "../json.js";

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
