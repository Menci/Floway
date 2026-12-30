import {
  PLUGIN_STORAGE_MAX_KEY_LENGTH,
  type PluginFileEntry,
  type PluginFileMetadata,
  type PluginFilePutOptions,
  type PluginFileStore,
  type PluginKvConditionalWriteResult,
  type PluginKvEntry,
  type PluginKvStore,
  type PluginServerContext,
  type PluginStorageListOptions,
  type PluginStorageTtlOptions,
} from '@floway-dev/gateway-plugins-shared';
import {
  getRepo,
  type StoredPluginFileEntry,
  type StoredPluginKvEntry,
} from '@floway-dev/gateway-repo';
import { getFileStore } from '@floway-dev/platform';

const utf8Encoder = new TextEncoder();

const assertStorageActive = (
  pluginId: string,
  surface: 'ctx.kv' | 'ctx.files',
  isActive: () => boolean,
): void => {
  if (!isActive()) {
    throw new Error(
      `Plugin "${pluginId}" cannot invoke ${surface} during setup(ctx) or dry-run preflight; capture ${surface} in setup(ctx) and call it inside runtime handlers instead.`,
    );
  }
};

const assertOptionsObject = (options: unknown, label: string): void => {
  if (options !== undefined && (typeof options !== 'object' || options === null || Array.isArray(options))) {
    throw new TypeError(`${label} must be an object`);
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

const resolveTtlOptions = (
  options: PluginStorageTtlOptions | undefined,
  nowMs: number,
): number | null => {
  assertOptionsObject(options, 'Plugin storage options');
  return resolveExpiresAt(options?.ttlMs, nowMs);
};

const validateListOptions = (
  options: PluginStorageListOptions | undefined,
): PluginStorageListOptions => {
  assertOptionsObject(options, 'Plugin storage list options');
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

// Every write allocates a fresh UUID key so concurrent overwrites, failed puts,
// deletes, and expiration sweeps never race on a shared blob path.
const pluginFileStorageKey = (pluginId: string): string =>
  `plugins-data/${pluginId}/${crypto.randomUUID()}`;

// Each method resolves `getRepo()` on every invocation so Cloudflare Workers
// isolates always hit the current request's live D1 binding.
const createPluginKvStore = (
  pluginId: string,
  isActive: () => boolean,
): PluginKvStore => ({
  async get<T = unknown>(key: string): Promise<PluginKvEntry<T> | null> {
    assertStorageActive(pluginId, 'ctx.kv', isActive);
    assertStorageKey(key);
    const entry = await getRepo().pluginStorage.kvGet(pluginId, key, Date.now());
    return entry ? parseKvEntry<T>(pluginId, entry) : null;
  },

  async set(key: string, value: unknown, options?: PluginStorageTtlOptions): Promise<number> {
    assertStorageActive(pluginId, 'ctx.kv', isActive);
    assertStorageKey(key);
    const valueJson = serializeKvValue(value);
    const nowMs = Date.now();
    const expiresAt = resolveTtlOptions(options, nowMs);
    return await getRepo().pluginStorage.kvSet(pluginId, key, valueJson, expiresAt, nowMs);
  },

  async setIfAbsent(
    key: string,
    value: unknown,
    options?: PluginStorageTtlOptions,
  ): Promise<PluginKvConditionalWriteResult> {
    assertStorageActive(pluginId, 'ctx.kv', isActive);
    assertStorageKey(key);
    const valueJson = serializeKvValue(value);
    const nowMs = Date.now();
    const expiresAt = resolveTtlOptions(options, nowMs);
    return await getRepo().pluginStorage.kvSetIfAbsent(pluginId, key, valueJson, expiresAt, nowMs);
  },

  async compareAndSet(
    key: string,
    expectedVersion: number,
    value: unknown,
    options?: PluginStorageTtlOptions,
  ): Promise<PluginKvConditionalWriteResult> {
    assertStorageActive(pluginId, 'ctx.kv', isActive);
    assertStorageKey(key);
    if (typeof expectedVersion !== 'number') {
      throw new TypeError('Plugin KV expectedVersion must be a positive integer');
    }
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) {
      throw new RangeError('Plugin KV expectedVersion must be a positive integer');
    }
    const valueJson = serializeKvValue(value);
    const nowMs = Date.now();
    const expiresAt = resolveTtlOptions(options, nowMs);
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
    assertStorageActive(pluginId, 'ctx.kv', isActive);
    assertStorageKey(key);
    if (typeof delta !== 'number') {
      throw new TypeError('Plugin KV increment delta must be a finite number');
    }
    if (!Number.isFinite(delta)) {
      throw new RangeError('Plugin KV increment delta must be a finite number');
    }
    const nowMs = Date.now();
    const expiresAt = resolveTtlOptions(options, nowMs);
    return await getRepo().pluginStorage.kvIncrement(pluginId, key, delta, expiresAt, nowMs);
  },

  async delete(key: string): Promise<boolean> {
    assertStorageActive(pluginId, 'ctx.kv', isActive);
    assertStorageKey(key);
    return await getRepo().pluginStorage.kvDelete(pluginId, key, Date.now());
  },

  async list<T = unknown>(options?: PluginStorageListOptions): Promise<PluginKvEntry<T>[]> {
    assertStorageActive(pluginId, 'ctx.kv', isActive);
    const validated = validateListOptions(options);
    const entries = await getRepo().pluginStorage.kvList(pluginId, validated, Date.now());
    return entries.map(entry => parseKvEntry<T>(pluginId, entry));
  },
});

// Resolve `getRepo()` (and `getFileStore()` for blob I/O) on every invocation
// so Cloudflare Workers isolates always hit the current request's live D1 and
// R2 bindings.
const createPluginFileStore = (
  pluginId: string,
  isActive: () => boolean,
): PluginFileStore => ({
  async get(key: string): Promise<PluginFileEntry | null> {
    assertStorageActive(pluginId, 'ctx.files', isActive);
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
    assertStorageActive(pluginId, 'ctx.files', isActive);
    assertStorageKey(key);
    const stored = await getRepo().pluginStorage.fileGet(pluginId, key, Date.now());
    return stored ? toFileMetadata(stored) : null;
  },

  async put(
    key: string,
    data: Uint8Array | string,
    options?: PluginFilePutOptions,
  ): Promise<PluginFileMetadata> {
    assertStorageActive(pluginId, 'ctx.files', isActive);
    assertStorageKey(key);
    assertOptionsObject(options, 'Plugin file put options');
    const body = encodeFileData(data);
    const contentType = resolveContentType(data, options?.contentType);
    const nowMs = Date.now();
    const expiresAt = resolveExpiresAt(options?.ttlMs, nowMs);
    const storageKey = pluginFileStorageKey(pluginId);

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
        await fileStore.deleteKeys([storageKey]);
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
    assertStorageActive(pluginId, 'ctx.files', isActive);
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
    assertStorageActive(pluginId, 'ctx.files', isActive);
    const validated = validateListOptions(options);
    const entries = await getRepo().pluginStorage.fileList(pluginId, validated, Date.now());
    return entries.map(toFileMetadata);
  },
});

const alwaysActive = (): boolean => true;

export const createPluginStorage = (
  pluginId: string,
): Pick<PluginServerContext, 'kv' | 'files'> => ({
  kv: createPluginKvStore(pluginId, alwaysActive),
  files: createPluginFileStore(pluginId, alwaysActive),
});

// Gates storage handles behind an activation latch so `setup(ctx)` can capture
// `ctx.kv` / `ctx.files` into closures while rejecting any I/O during dry-run
// preflight or before live activation succeeds.
export const createSetupGatedPluginStorage = (pluginId: string): {
  readonly storage: Pick<PluginServerContext, 'kv' | 'files'>;
  readonly activate: () => void;
} => {
  let active = false;
  const isActive = () => active;
  return {
    storage: {
      kv: createPluginKvStore(pluginId, isActive),
      files: createPluginFileStore(pluginId, isActive),
    },
    activate: () => {
      active = true;
    },
  };
};
