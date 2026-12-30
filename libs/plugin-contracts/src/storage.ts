/** Maximum length of a plugin KV or file storage key, prefix, or cursor, in UTF-16 code units. */
export const PLUGIN_STORAGE_MAX_KEY_LENGTH = 512;

export const PLUGIN_STORAGE_DEFAULT_LIST_LIMIT = 1_000;

export const PLUGIN_STORAGE_MAX_LIST_LIMIT = 10_000;

/** Maximum serialized UTF-8 byte length of a single KV value (1 MiB). */
export const PLUGIN_KV_MAX_VALUE_BYTES = 1_048_576;

export interface PluginStorageTtlOptions {
  /** Positive safe-integer lifetime in milliseconds such that `now + ttlMs <= Number.MAX_SAFE_INTEGER`. */
  readonly ttlMs?: number;
}

export type PluginKvIncrementTtlMode = 'reset' | 'create-only';

export interface PluginKvIncrementOptions extends PluginStorageTtlOptions {
  /**
   * Controls how `ttlMs` applies when incrementing an existing live key.
   * Passing `ttlMode` without `ttlMs` throws `TypeError`.
   * - `'reset'` (default when `ttlMs` is provided): sets `expiresAt = now + ttlMs` on both new/recreated and live keys.
   * - `'create-only'`: sets `expiresAt = now + ttlMs` only when creating a missing key or recreating an expired key; preserves a live key's existing `expiresAt`.
   */
  readonly ttlMode?: PluginKvIncrementTtlMode;
}

export interface PluginKvCompareAndSetOptions {
  /**
   * Controls the updated entry's TTL:
   * - omitted (`undefined`): preserves the existing live entry's `expiresAt`.
   * - `null`: clears the TTL (`expiresAt = null`).
   * - positive safe integer (with `now + ttlMs <= Number.MAX_SAFE_INTEGER`): sets `expiresAt = now + ttlMs`.
   */
  readonly ttlMs?: number | null;
}

export interface PluginStorageListOptions {
  /** Literal, case-sensitive key prefix filter (`0..PLUGIN_STORAGE_MAX_KEY_LENGTH` UTF-16 code units, NUL-free). */
  readonly prefix?: string;
  /** Exclusive keyset cursor (non-empty NUL-free string `<= PLUGIN_STORAGE_MAX_KEY_LENGTH`, UTF-8 `BINARY` order: `key > cursor`). */
  readonly cursor?: string;
  /** Positive safe-integer page size in `[1, PLUGIN_STORAGE_MAX_LIST_LIMIT]`; defaults to `PLUGIN_STORAGE_DEFAULT_LIST_LIMIT`. */
  readonly limit?: number;
}

export interface PluginStorageListPage<T> {
  readonly items: readonly T[];
  /** Exclusive keyset cursor for the next page, or `null` when no more matching live entries exist. */
  readonly nextCursor: string | null;
}

export interface PluginKvEntry<T = unknown> {
  readonly key: string;
  readonly value: T;
  /** Monotonic optimistic-concurrency version starting at `1`; resets to `1` when recreated after expiry or deletion. */
  readonly version: number;
  /** Expiration timestamp in Unix milliseconds, or `null` when the entry does not expire. */
  readonly expiresAt: number | null;
  /** Last write timestamp in Unix milliseconds. */
  readonly updatedAt: number;
}

export type PluginKvConditionalWriteResult =
  | { readonly ok: true; readonly version: number }
  | { readonly ok: false };

/**
 * Per-plugin isolated JSON key-value store.
 *
 * Input validation: keys must be non-empty, NUL-free strings of at most
 * `PLUGIN_STORAGE_MAX_KEY_LENGTH` UTF-16 code units (`TypeError` for non-string,
 * `RangeError` for empty, overlong, or NUL-containing keys). Non-object, `null`,
 * or array `options` arguments throw `TypeError`; invalid `ttlMs`, `ttlMode`,
 * `prefix`, `cursor`, `limit`, `expectedVersion`, or `delta` values throw
 * `TypeError` or `RangeError`.
 *
 * Value serialization: values are encoded with `JSON.stringify`; values that
 * produce `undefined` (such as `undefined`, functions, or symbols) throw
 * `TypeError`, top-level non-finite numbers (`NaN`, `±Infinity`) throw
 * `RangeError`, and serialized UTF-8 JSON payloads exceeding
 * `PLUGIN_KV_MAX_VALUE_BYTES` throw `RangeError`.
 *
 * Setup-time restriction: invoking any method during dry-run preflight or
 * `setup(ctx)` rejects.
 */
export interface PluginKvStore {
  /** Returns the live entry for `key`, or `null` if missing or expired. */
  get<T = unknown>(key: string): Promise<PluginKvEntry<T> | null>;

  /**
   * Unconditionally writes `value` and returns the new `version` (`1` when
   * creating a new key or replacing an expired entry; `version + 1` on a live
   * overwrite). Omitting `options?.ttlMs` clears any existing TTL (`expiresAt = null`).
   */
  set(key: string, value: unknown, options?: PluginStorageTtlOptions): Promise<number>;

  /**
   * Inserts `value` with `version: 1` only when `key` is absent or expired
   * (even before background expiry sweeps). Returns `{ ok: false }` without
   * mutating when a live entry already exists.
   */
  setIfAbsent(key: string, value: unknown, options?: PluginStorageTtlOptions): Promise<PluginKvConditionalWriteResult>;

  /**
   * Atomically updates `key` only when a live entry exists with
   * `version === expectedVersion`, incrementing `version` by 1; returns
   * `{ ok: false }` when missing, expired, or mismatched. TTL updates follow
   * `PluginKvCompareAndSetOptions.ttlMs` (omitting `ttlMs` preserves existing TTL).
   */
  compareAndSet(
    key: string,
    expectedVersion: number,
    value: unknown,
    options?: PluginKvCompareAndSetOptions,
  ): Promise<PluginKvConditionalWriteResult>;

  /**
   * Atomically adds finite `delta` (defaults to `1`; accepts zero, negative,
   * and fractional numbers) and returns the resulting numeric value. Missing
   * or expired entries initialize to `delta` with `version: 1`. Omitting
   * `options?.ttlMs` sets `expiresAt = null` on new/recreated entries and
   * preserves existing TTL on live entries; when `ttlMs` is provided, see
   * `PluginKvIncrementOptions.ttlMode`. Throws `TypeError` without mutating
   * when the live value is non-numeric or the sum overflows IEEE 754 `number`.
   */
  increment(key: string, delta?: number, options?: PluginKvIncrementOptions): Promise<number>;

  /**
   * Deletes `key` (including any expired entry) and returns `true` only if a
   * live entry existed at deletion time.
   */
  delete(key: string): Promise<boolean>;

  /** Lists a page of live entries sorted ascending by UTF-8 byte order (`BINARY`). */
  list<T = unknown>(options?: PluginStorageListOptions): Promise<PluginStorageListPage<PluginKvEntry<T>>>;
}

export interface PluginFileByteRange {
  /** Non-negative safe-integer starting byte offset. */
  readonly offset: number;
  /** Non-negative safe-integer byte count to read (`offset + length <= Number.MAX_SAFE_INTEGER`). */
  readonly length: number;
}

export interface PluginFileReadOptions {
  /** Byte slice to read; returned `sizeBytes` remains the full stored file size. */
  readonly range?: PluginFileByteRange;
}

export interface PluginFilePutOptions extends PluginStorageTtlOptions {
  /** Non-empty MIME type string; defaults to `'text/plain; charset=utf-8'` for strings and `'application/octet-stream'` for `Uint8Array` or `ReadableStream`. */
  readonly contentType?: string;
}

export interface PluginFileMetadata {
  readonly key: string;
  readonly contentType: string;
  /** Full stored file size in bytes (unchanged when reading a byte `range`). */
  readonly sizeBytes: number;
  /** Expiration timestamp in Unix milliseconds, or `null` when the file does not expire. */
  readonly expiresAt: number | null;
  /** Last write timestamp in Unix milliseconds. */
  readonly updatedAt: number;
}

export interface PluginFileEntry extends PluginFileMetadata {
  readonly data: Uint8Array;
}

export interface PluginFileStreamEntry extends PluginFileMetadata {
  readonly body: ReadableStream<Uint8Array>;
}

/**
 * Per-plugin isolated binary/text file store.
 *
 * Key validation, options validation, and setup-time restrictions follow
 * `PluginKvStore`.
 */
export interface PluginFileStore {
  /**
   * Returns live file metadata and payload bytes (or the requested `range`
   * slice), or `null` if missing, expired, or backing blob is absent.
   */
  get(key: string, options?: PluginFileReadOptions): Promise<PluginFileEntry | null>;

  /**
   * Streams a live file (or requested `range` slice) without buffering the
   * full blob, or returns `null` if missing, expired, or backing blob is absent.
   */
  getStream(key: string, options?: PluginFileReadOptions): Promise<PluginFileStreamEntry | null>;

  /** Returns live file metadata without reading the backing blob bytes, or `null` if missing or expired. */
  head(key: string): Promise<PluginFileMetadata | null>;

  /**
   * Stores or overwrites `key` with binary (`Uint8Array`) or UTF-8 string
   * payload and returns the stored metadata. Omitting `options?.ttlMs` clears
   * any existing TTL (`expiresAt = null`); omitting `options?.contentType`
   * applies the defaults documented on `PluginFilePutOptions.contentType`.
   */
  put(key: string, data: Uint8Array | string, options?: PluginFilePutOptions): Promise<PluginFileMetadata>;

  /**
   * Streams a `ReadableStream<Uint8Array>` directly into blob storage without
   * buffering the full payload, counting `sizeBytes` on the fly, and returns
   * the stored metadata. Omitting `options?.ttlMs` clears any existing TTL
   * (`expiresAt = null`); omitting `options?.contentType` applies the default
   * documented on `PluginFilePutOptions.contentType`.
   */
  putStream(
    key: string,
    body: ReadableStream<Uint8Array>,
    options?: PluginFilePutOptions,
  ): Promise<PluginFileMetadata>;

  /**
   * Deletes `key` (including any expired entry and its backing blob) and
   * returns `true` only if a live file existed at deletion time.
   */
  delete(key: string): Promise<boolean>;

  /** Lists a page of metadata for live files sorted ascending by UTF-8 byte order (`BINARY`). */
  list(options?: PluginStorageListOptions): Promise<PluginStorageListPage<PluginFileMetadata>>;
}
