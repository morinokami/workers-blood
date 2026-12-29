import { streamOf } from "../body.js";

/**
 * `pkg/workers/r2.blood` sends its structs as lists of their fields.
 * @typedef {[offset?: number, length?: number, suffix?: number]} Range
 * @typedef {[etagMatches?: string, etagDoesNotMatch?: string, uploadedBefore?: Date, uploadedAfter?: Date]} Condition
 * @typedef {[contentType?: string, contentLanguage?: string, contentDisposition?: string, contentEncoding?: string,
 *   cacheControl?: string, cacheExpiry?: Date, custom?: Record<string, string>]} Metadata
 * @typedef {Uint8Array | import("../body.js").BodySource | null} Value
 */

/** `R2.Live` in `pkg/workers/r2.blood` calls these. */
export const r2 = {
  /**
   * @param {R2Bucket} bucket
   * @param {string} key
   */
  async head(bucket, key) {
    const object = await bucket.head(key);
    return object && describe(object);
  },

  /**
   * @param {R2Bucket} bucket
   * @param {string} key
   * @param {Range} [range]
   * @param {Condition} [condition]
   */
  async get(bucket, key, range, condition) {
    const object = await bucket.get(key, {
      range: range && rangeOf(range),
      onlyIf: condition && conditionOf(condition),
    });
    return object && describe(object);
  },

  /**
   * @param {R2Bucket} bucket
   * @param {string} key
   * @param {Value} value
   * @param {Metadata} metadata
   * @param {Condition} [condition]
   */
  async put(bucket, key, value, metadata, condition) {
    const object = await bucket.put(key, contentOf(value), {
      ...metadataOf(metadata),
      onlyIf: condition && conditionOf(condition),
    });
    return object && describe(object);
  },

  /**
   * @param {R2Bucket} bucket
   * @param {string[]} keys
   */
  delete(bucket, keys) {
    return bucket.delete(keys);
  },

  /**
   * @param {R2Bucket} bucket
   * @param {string} prefix
   * @param {string} delimiter
   * @param {number | undefined} limit
   * @param {string | undefined} cursor
   * @param {string | undefined} startAfter
   * @param {boolean} withMetadata
   */
  async list(bucket, prefix, delimiter, limit, cursor, startAfter, withMetadata) {
    const page = await bucket.list({
      prefix,
      delimiter: delimiter || undefined,
      limit,
      cursor,
      startAfter,
      include: withMetadata ? ["httpMetadata", "customMetadata"] : [],
    });
    return [
      page.truncated ? page.cursor : undefined,
      page.delimitedPrefixes.length,
      ...page.delimitedPrefixes,
      page.objects.length,
      ...page.objects.flatMap(describe),
    ];
  },

  /**
   * @param {R2Bucket} bucket
   * @param {string} key
   * @param {Metadata} metadata
   */
  async createMultipartUpload(bucket, key, metadata) {
    return (await bucket.createMultipartUpload(key, metadataOf(metadata))).uploadId;
  },

  /**
   * @param {R2Bucket} bucket
   * @param {string} key
   * @param {string} uploadId
   * @param {number} partNumber
   * @param {Value} value
   */
  async uploadPart(bucket, key, uploadId, partNumber, value) {
    return (
      await bucket.resumeMultipartUpload(key, uploadId).uploadPart(partNumber, contentOf(value))
    ).etag;
  },

  /**
   * @param {R2Bucket} bucket
   * @param {string} key
   * @param {string} uploadId
   * @param {R2UploadedPart[]} parts
   */
  async completeMultipartUpload(bucket, key, uploadId, parts) {
    return describe(await bucket.resumeMultipartUpload(key, uploadId).complete(parts));
  },

  /**
   * @param {R2Bucket} bucket
   * @param {string} key
   * @param {string} uploadId
   */
  abortMultipartUpload(bucket, key, uploadId) {
    return bucket.resumeMultipartUpload(key, uploadId).abort();
  },
};

/** @param {Range} range */
const rangeOf = ([offset, length, suffix]) => /** @type {R2Range} */ ({ offset, length, suffix });

/** @param {Condition} condition */
const conditionOf = ([etagMatches, etagDoesNotMatch, uploadedBefore, uploadedAfter]) => ({
  etagMatches,
  etagDoesNotMatch,
  uploadedBefore,
  uploadedAfter,
});

/** @param {Metadata} metadata */
const metadataOf = ([
  contentType,
  contentLanguage,
  contentDisposition,
  contentEncoding,
  cacheControl,
  cacheExpiry,
  customMetadata,
]) => ({
  httpMetadata: {
    contentType,
    contentLanguage,
    contentDisposition,
    contentEncoding,
    cacheControl,
    cacheExpiry,
  },
  customMetadata,
});

/** @param {Value} value */
const contentOf = (value) =>
  (value === null || value instanceof Uint8Array ? value : streamOf(value)) ?? "";

/**
 * What `workers.internal.Reader.object` in `pkg/workers/r2.blood` reads.
 * @param {R2Object | R2ObjectBody} object
 */
function describe(object) {
  const {
    contentType,
    contentLanguage,
    contentDisposition,
    contentEncoding,
    cacheControl,
    cacheExpiry,
  } = object.httpMetadata ?? {};
  const custom = Object.entries(object.customMetadata ?? {});
  return [
    object.key,
    object.size,
    object.etag,
    object.version,
    object.uploaded,
    contentType,
    contentLanguage,
    contentDisposition,
    contentEncoding,
    cacheControl,
    cacheExpiry,
    custom.length,
    ...custom.flat(),
    "body" in object ? object : undefined,
  ];
}
