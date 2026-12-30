/**
 * Maximum length of a plugin KV or file storage key (or list prefix), in UTF-16
 * code units. Exported as a runtime value from `@floway-dev/plugin-sdk` for
 * Node/SDK tooling; compiled plugin entries use `import type` or literal `512`.
 */
export const PLUGIN_STORAGE_MAX_KEY_LENGTH = 512;

export interface PluginStorageTtlOptions {
  /** Positive safe-integer lifetime in milliseconds such that `now + ttlMs <= Number.MAX_SAFE_INTEGER`. */
  readonly ttlMs?: number;
}

export interface PluginStorageListOptions {
  /** Literal, case-sensitive key prefix filter (`0..PLUGIN_STORAGE_MAX_KEY_LENGTH` UTF-16 code units, NUL-free). */
  readonly prefix?: string;
  /** Positive safe-integer maximum number of live entries to return. */
  readonly limit?: number;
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
 * or array `options` arguments throw `TypeError`; invalid `ttlMs`, `prefix`,
 * `limit`, `expectedVersion`, or `delta` values throw `TypeError` or `RangeError`.
 *
 * Value serialization: values are encoded with `JSON.stringify`; values that
 * produce `undefined` (such as `undefined`, functions, or symbols) throw
 * `TypeError`, and top-level non-finite numbers (`NaN`, `±Infinity`) throw
 * `RangeError`.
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
   * `version === expectedVersion`, incrementing `version` by 1. Omitting
   * `options?.ttlMs` clears any existing TTL (`expiresAt = null`). Returns
   * `{ ok: false }` when missing, expired, or mismatched.
   */
  compareAndSet(
    key: string,
    expectedVersion: number,
    value: unknown,
    options?: PluginStorageTtlOptions,
  ): Promise<PluginKvConditionalWriteResult>;

  /**
   * Atomically adds finite `delta` (defaults to `1`; accepts zero, negative,
   * and fractional numbers) and returns the resulting numeric value.
   * Missing or expired entries are initialized to `delta` with `version: 1`.
   * On a live numeric entry, omitting `options?.ttlMs` preserves the existing
   * TTL, while providing `options.ttlMs` replaces it from the write timestamp.
   * Throws `TypeError` without mutating when the live value is non-numeric or
   * the sum overflows IEEE 754 `number`.
   */
  increment(key: string, delta?: number, options?: PluginStorageTtlOptions): Promise<number>;

  /**
   * Deletes `key` (including any expired entry) and returns `true` only if a
   * live entry existed at deletion time.
   */
  delete(key: string): Promise<boolean>;

  /**
   * Lists live entries sorted ascending by UTF-8 byte order (`BINARY`), with
   * optional literal case-sensitive `prefix` and `limit`.
   */
  list<T = unknown>(options?: PluginStorageListOptions): Promise<PluginKvEntry<T>[]>;
}

export interface PluginFilePutOptions extends PluginStorageTtlOptions {
  /** Non-empty MIME type string; defaults to `'text/plain; charset=utf-8'` for strings and `'application/octet-stream'` for `Uint8Array`. */
  readonly contentType?: string;
}

export interface PluginFileMetadata {
  readonly key: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  /** Expiration timestamp in Unix milliseconds, or `null` when the file does not expire. */
  readonly expiresAt: number | null;
  /** Last write timestamp in Unix milliseconds. */
  readonly updatedAt: number;
}

export interface PluginFileEntry extends PluginFileMetadata {
  readonly data: Uint8Array;
}

/**
 * Per-plugin isolated binary/text file store.
 *
 * Key validation, options validation, and setup-time restrictions follow
 * `PluginKvStore`.
 */
export interface PluginFileStore {
  /** Returns live file metadata and payload bytes, or `null` if missing, expired, or backing blob is absent. */
  get(key: string): Promise<PluginFileEntry | null>;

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
   * Deletes `key` (including any expired entry and its backing blob) and
   * returns `true` only if a live file existed at deletion time.
   */
  delete(key: string): Promise<boolean>;

  /**
   * Lists metadata for live files sorted ascending by UTF-8 byte order
   * (`BINARY`), with optional literal case-sensitive `prefix` and `limit`.
   */
  list(options?: PluginStorageListOptions): Promise<PluginFileMetadata[]>;
}
