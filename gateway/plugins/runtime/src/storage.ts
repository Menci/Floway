import {
  PLUGIN_ID_PATTERN,
  type PluginFileEntry,
  type PluginFileMetadata,
  type PluginFilePutOptions,
  type PluginFileStore,
  type PluginKvConditionalWriteResult,
  type PluginKvEntry,
  type PluginKvStore,
  type PluginStorageListOptions,
  type PluginStorageTtlOptions,
} from '@floway-dev/gateway-plugins-shared';
import {
  getRepo,
  type StoredPluginFileEntry,
  type StoredPluginKvEntry,
} from '@floway-dev/gateway-repo';
import { getFileStore, sha256Hex } from '@floway-dev/platform';

export const PLUGIN_STORAGE_MAX_KEY_LENGTH = 512;

const utf8Encoder = new TextEncoder();

const assertPluginId = (pluginId: string): void => {
  if (typeof pluginId !== 'string' || !PLUGIN_ID_PATTERN.test(pluginId)) {
    throw new TypeError(`Invalid plugin storage pluginId: "${String(pluginId)}"`);
  }
};

const assertStorageKey = (key: string): void => {
  if (typeof key !== 'string') {
    throw new TypeError('Plugin storage key must be a string');
  }
  if (key.length === 0) {
    throw new RangeError('Plugin storage key must not be empty');
  }
  if (key.length > PLUGIN_STORAGE_MAX_KEY_LENGTH) {
    throw new RangeError(`Plugin storage key exceeds maximum length of ${PLUGIN_STORAGE_MAX_KEY_LENGTH} characters`);
  }
  if (key.includes('\0')) {
    throw new RangeError('Plugin storage key must not contain NUL characters');
  }
};

const resolveExpiresAt = (ttlMs: number | undefined, nowMs: number): number | null => {
  if (ttlMs === undefined) return null;
  if (typeof ttlMs !== 'number') {
    throw new TypeError('Plugin storage ttlMs must be a finite positive integer');
  }
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0 || !Number.isSafeInteger(nowMs + ttlMs)) {
    throw new RangeError('Plugin storage ttlMs must be a finite positive integer');
  }
  return nowMs + ttlMs;
};

const validateListOptions = (
  options: PluginStorageListOptions | undefined,
): PluginStorageListOptions => {
  if (options === undefined) return {};
  const result: { prefix?: string; limit?: number } = {};
  if (options.prefix !== undefined) {
    if (typeof options.prefix !== 'string') {
      throw new TypeError('Plugin storage list prefix must be a string');
    }
    if (options.prefix.includes('\0')) {
      throw new RangeError('Plugin storage list prefix must not contain NUL characters');
    }
    if (options.prefix.length > PLUGIN_STORAGE_MAX_KEY_LENGTH) {
      throw new RangeError(
        `Plugin storage list prefix exceeds maximum length of ${PLUGIN_STORAGE_MAX_KEY_LENGTH} characters`,
      );
    }
    result.prefix = options.prefix;
  }
  if (options.limit !== undefined) {
    if (typeof options.limit !== 'number') {
      throw new TypeError('Plugin storage list limit must be a positive integer');
    }
    if (!Number.isSafeInteger(options.limit) || options.limit < 1) {
      throw new RangeError('Plugin storage list limit must be a positive integer');
    }
    result.limit = options.limit;
  }
  return result;
};

const serializeKvValue = (value: unknown): string => {
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new RangeError('Plugin KV numeric value must be finite');
  }
  const encoded = JSON.stringify(value);
  if (encoded === undefined) {
    throw new TypeError('Plugin KV value must be JSON-serializable');
  }
  return encoded;
};

const parseKvEntry = <T>(pluginId: string, entry: StoredPluginKvEntry): PluginKvEntry<T> => {
  let value: T;
  try {
    value = JSON.parse(entry.valueJson) as T;
  } catch (cause) {
    throw new Error(
      `Stored plugin KV entry is malformed JSON for plugin "${pluginId}" key "${entry.key}"`,
      { cause },
    );
  }
  return {
    key: entry.key,
    value,
    version: entry.version,
    expiresAt: entry.expiresAt,
    updatedAt: entry.updatedAt,
  };
};

const toFileMetadata = (entry: StoredPluginFileEntry): PluginFileMetadata => ({
  key: entry.key,
  contentType: entry.contentType,
  sizeBytes: entry.sizeBytes,
  expiresAt: entry.expiresAt,
  updatedAt: entry.updatedAt,
});

const encodeFileData = (data: Uint8Array | string): Uint8Array => {
  if (typeof data === 'string') return utf8Encoder.encode(data);
  if (data instanceof Uint8Array) return data;
  throw new TypeError('Plugin file storage data must be a Uint8Array or string');
};

const resolveContentType = (
  data: Uint8Array | string,
  contentType: string | undefined,
): string => {
  if (contentType === undefined) {
    return typeof data === 'string' ? 'text/plain; charset=utf-8' : 'application/octet-stream';
  }
  if (typeof contentType !== 'string' || contentType.trim().length === 0) {
    throw new TypeError('Plugin file storage contentType must be a non-empty string');
  }
  return contentType.trim();
};

const pluginFileStorageKey = async (pluginId: string, key: string): Promise<string> =>
  `plugins-data/${pluginId}/${await sha256Hex(utf8Encoder.encode(key))}`;

// Each method resolves `getRepo()` dynamically on every invocation rather than
// closing over a startup/setup Repo so Cloudflare Workers isolates always hit
// the current request's live D1 binding.
export const createPluginKvStore = (pluginId: string): PluginKvStore => {
  assertPluginId(pluginId);

  return {
    async get<T = unknown>(key: string): Promise<PluginKvEntry<T> | null> {
      assertStorageKey(key);
      const entry = await getRepo().pluginStorage.kvGet(pluginId, key, Date.now());
      return entry ? parseKvEntry<T>(pluginId, entry) : null;
    },

    async set(key: string, value: unknown, options?: PluginStorageTtlOptions): Promise<number> {
      assertStorageKey(key);
      const valueJson = serializeKvValue(value);
      const nowMs = Date.now();
      const expiresAt = resolveExpiresAt(options?.ttlMs, nowMs);
      return await getRepo().pluginStorage.kvSet(pluginId, key, valueJson, expiresAt, nowMs);
    },

    async setIfAbsent(
      key: string,
      value: unknown,
      options?: PluginStorageTtlOptions,
    ): Promise<PluginKvConditionalWriteResult> {
      assertStorageKey(key);
      const valueJson = serializeKvValue(value);
      const nowMs = Date.now();
      const expiresAt = resolveExpiresAt(options?.ttlMs, nowMs);
      return await getRepo().pluginStorage.kvSetIfAbsent(pluginId, key, valueJson, expiresAt, nowMs);
    },

    async compareAndSet(
      key: string,
      expectedVersion: number,
      value: unknown,
      options?: PluginStorageTtlOptions,
    ): Promise<PluginKvConditionalWriteResult> {
      assertStorageKey(key);
      if (typeof expectedVersion !== 'number') {
        throw new TypeError('Plugin KV expectedVersion must be a positive integer');
      }
      if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) {
        throw new RangeError('Plugin KV expectedVersion must be a positive integer');
      }
      const valueJson = serializeKvValue(value);
      const nowMs = Date.now();
      const expiresAt = resolveExpiresAt(options?.ttlMs, nowMs);
      return await getRepo().pluginStorage.kvCompareAndSet(
        pluginId,
        key,
        expectedVersion,
        valueJson,
        expiresAt,
        nowMs,
      );
    },

    async increment(
      key: string,
      delta = 1,
      options?: PluginStorageTtlOptions,
    ): Promise<number> {
      assertStorageKey(key);
      if (typeof delta !== 'number') {
        throw new TypeError('Plugin KV increment delta must be a finite number');
      }
      if (!Number.isFinite(delta)) {
        throw new RangeError('Plugin KV increment delta must be a finite number');
      }
      const nowMs = Date.now();
      const expiresAt = resolveExpiresAt(options?.ttlMs, nowMs);
      return await getRepo().pluginStorage.kvIncrement(pluginId, key, delta, expiresAt, nowMs);
    },

    async delete(key: string): Promise<boolean> {
      assertStorageKey(key);
      return await getRepo().pluginStorage.kvDelete(pluginId, key, Date.now());
    },

    async list<T = unknown>(options?: PluginStorageListOptions): Promise<PluginKvEntry<T>[]> {
      const validated = validateListOptions(options);
      const entries = await getRepo().pluginStorage.kvList(pluginId, validated, Date.now());
      return entries.map(entry => parseKvEntry<T>(pluginId, entry));
    },
  };
};

// Each method resolves `getRepo()` and `getFileStore()` dynamically on every
// invocation so Cloudflare Workers isolates always hit the current request's
// live D1 and R2 bindings.
export const createPluginFileStore = (pluginId: string): PluginFileStore => {
  assertPluginId(pluginId);

  return {
    async get(key: string): Promise<PluginFileEntry | null> {
      assertStorageKey(key);
      const repo = getRepo();
      const fileStore = getFileStore();
      const stored = await repo.pluginStorage.fileGet(pluginId, key, Date.now());
      if (stored === null) return null;
      const data = await fileStore.get(stored.storageKey);
      if (data === null) return null;
      return {
        ...toFileMetadata(stored),
        data,
      };
    },

    async head(key: string): Promise<PluginFileMetadata | null> {
      assertStorageKey(key);
      const stored = await getRepo().pluginStorage.fileGet(pluginId, key, Date.now());
      return stored ? toFileMetadata(stored) : null;
    },

    async put(
      key: string,
      data: Uint8Array | string,
      options?: PluginFilePutOptions,
    ): Promise<PluginFileMetadata> {
      assertStorageKey(key);
      const body = encodeFileData(data);
      const contentType = resolveContentType(data, options?.contentType);
      const nowMs = Date.now();
      const expiresAt = resolveExpiresAt(options?.ttlMs, nowMs);
      const storageKey = await pluginFileStorageKey(pluginId, key);

      const repo = getRepo();
      const fileStore = getFileStore();
      await fileStore.put(storageKey, body);
      try {
        await repo.pluginStorage.filePut(pluginId, {
          key,
          storageKey,
          contentType,
          sizeBytes: body.byteLength,
          expiresAt,
          updatedAt: nowMs,
        });
      } catch (error) {
        try {
          const committed = await repo.pluginStorage.fileGet(pluginId, key, 0);
          if (committed?.storageKey !== storageKey) {
            await fileStore.deleteKeys([storageKey]);
          }
        } catch (cleanupError) {
          console.error(
            `[plugins] failed to clean up uncommitted plugin file "${storageKey}":`,
            cleanupError,
          );
        }
        throw error;
      }

      return {
        key,
        contentType,
        sizeBytes: body.byteLength,
        expiresAt,
        updatedAt: nowMs,
      };
    },

    async delete(key: string): Promise<boolean> {
      assertStorageKey(key);
      const repo = getRepo();
      const fileStore = getFileStore();
      const result = await repo.pluginStorage.fileDelete(pluginId, key, Date.now());
      if (result.storageKey !== null) {
        await fileStore.deleteKeys([result.storageKey]);
      }
      return result.deleted;
    },

    async list(options?: PluginStorageListOptions): Promise<PluginFileMetadata[]> {
      const validated = validateListOptions(options);
      const entries = await getRepo().pluginStorage.fileList(pluginId, validated, Date.now());
      return entries.map(toFileMetadata);
    },
  };
};

// Dry-run preflight attaches full-shaped storage handles so setup(ctx) can
// capture `ctx.kv` / `ctx.files` into closures, while rejecting any eager I/O
// so unapplied or candidate archives cannot read or mutate live plugin storage.
const preflightUnavailableError = (pluginId: string, surface: 'ctx.kv' | 'ctx.files'): Error =>
  new Error(
    `Plugin "${pluginId}" cannot invoke ${surface} during dry-run preflight; capture ${surface} in setup(ctx) and call it inside runtime handlers instead.`,
  );

export const createPreflightBlockedKvStore = (pluginId: string): PluginKvStore => {
  const reject = () => Promise.reject(preflightUnavailableError(pluginId, 'ctx.kv'));
  return {
    get: reject,
    set: reject,
    setIfAbsent: reject,
    compareAndSet: reject,
    increment: reject,
    delete: reject,
    list: reject,
  };
};

export const createPreflightBlockedFileStore = (pluginId: string): PluginFileStore => {
  const reject = () => Promise.reject(preflightUnavailableError(pluginId, 'ctx.files'));
  return {
    get: reject,
    head: reject,
    put: reject,
    delete: reject,
    list: reject,
  };
};
