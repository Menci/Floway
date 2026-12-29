import { responsesContentHasherFor, type GatewayAuth } from '../../pipelines/common/index.ts';
import { defaultOffloadLargeRequestFields } from '@floway-dev/gateway-contracts';
import { SPILLED_FILE_STAGE_GRACE_MS, type Repo } from '@floway-dev/gateway-repo';
import {
  createJsonSpillStreamParser,
  type JsonSpillStreamParser,
} from '@floway-dev/json';
import type { ExternalBlobEncoding, JsonSpillSchema } from '@floway-dev/json-shared';
import {
  getRuntimeKind,
  PackFileStore,
  sha256Hex,
  type FileStore,
  type FileStoreByteRange,
} from '@floway-dev/platform';

// Body gate keeps smaller bodies on in-memory `parseJSONWithRawNumbers()` with
// zero storage I/O; leaf threshold targets large embedded media/attachments while
// keeping ordinary text and tool outputs inline. Every spilled leaf in one HTTP
// request or WebSocket turn streams sequentially into a single pack object so
// multi-blob payloads incur one staging row and one storage object write.
export const INBOUND_JSON_OFFLOAD_BODY_THRESHOLD_BYTES = 4 * 1024 * 1024;
const INBOUND_JSON_OFFLOAD_LEAF_THRESHOLD_BYTES = 128 * 1024;
const INBOUND_JSON_PACK_FILE_ROOT = 'inbound-json-packs/v1/';
const INBOUND_JSON_PACK_VIRTUAL_ROOT = `${INBOUND_JSON_PACK_FILE_ROOT}virtual/`;
const PACK_LEASE_RENEW_INTERVAL_MS = Math.floor(SPILLED_FILE_STAGE_GRACE_MS / 2);

const textEncoder = new TextEncoder();

export const isInboundJsonOffloadEnabled = async (repo: Repo): Promise<boolean> => {
  const settings = await repo.siteSettings.get();
  return settings.offloadLargeRequestFields ?? defaultOffloadLargeRequestFields(getRuntimeKind());
};

export class InboundJsonOffloadSession {
  readonly packId = crypto.randomUUID();
  private readonly virtualPrefix: string;
  private sequence = 0;
  readonly fileStore: PackFileStore;

  constructor(
    private readonly apiKeyId: string,
    private readonly repo: Repo,
    private readonly underlyingFileStore: FileStore,
  ) {
    this.virtualPrefix = `${INBOUND_JSON_PACK_VIRTUAL_ROOT}${this.packId}/`;
    this.fileStore = new PackFileStore({
      underlying: underlyingFileStore,
      virtualKeyPrefix: this.virtualPrefix,
      allocatePackFileKey: () => this.allocatePackFileKey(),
    });
  }

  private async allocatePackFileKey(): Promise<string> {
    const apiKeyHash = await sha256Hex(textEncoder.encode(this.apiKeyId));
    const fileKey = `${INBOUND_JSON_PACK_FILE_ROOT}${apiKeyHash}/${this.packId}.pack`;
    await this.repo.spilledFiles.stageInboundPack(
      fileKey,
      this.apiKeyId,
      this.packId,
      Date.now() + SPILLED_FILE_STAGE_GRACE_MS,
    );
    return fileKey;
  }

  getPackFileKey(): string | null {
    return this.fileStore.getPackFileKey();
  }

  allocateVirtualKey(encoding: ExternalBlobEncoding): string {
    const seq = this.sequence;
    this.sequence += 1;
    const ext = encoding === 'base64-binary' ? 'bin' : 'txt';
    return `${this.virtualPrefix}${seq}.${ext}`;
  }

  async commit(): Promise<boolean> {
    return (await this.fileStore.commit()) !== null;
  }

  async discard(reason?: unknown): Promise<void> {
    try {
      await this.fileStore.close(reason);
      const packKey = this.fileStore.getPackFileKey();
      if (packKey === null) return;
      const token = crypto.randomUUID();
      const claimed = await this.repo.spilledFiles.claimStagedInboundPack(
        token,
        packKey,
        Date.now(),
      );
      if (!claimed) return;
      await this.underlyingFileStore.deleteKeys([packKey]);
      await this.repo.spilledFiles.acknowledge(token);
    } catch (error) {
      console.error('[inbound-offload] staged discard failed:', error);
    }
  }
}

export const createInboundJsonSpillParser = (options: {
  readonly session: InboundJsonOffloadSession;
  readonly spillSchema: JsonSpillSchema;
  readonly auth: GatewayAuth;
  readonly signal: AbortSignal;
}): JsonSpillStreamParser => createJsonSpillStreamParser({
  fileStore: options.session.fileStore,
  allocateFileKey: encoding => options.session.allocateVirtualKey(encoding),
  spillSchema: options.spillSchema,
  createTextHasher: () => responsesContentHasherFor(options.auth).createBlobTextHasher(),
  thresholdBytes: INBOUND_JSON_OFFLOAD_LEAF_THRESHOLD_BYTES,
  signal: options.signal,
});

const packIdFromVirtualKey = (key: string): string | null => {
  if (!key.startsWith(INBOUND_JSON_PACK_VIRTUAL_ROOT)) return null;
  const slashIndex = key.indexOf('/', INBOUND_JSON_PACK_VIRTUAL_ROOT.length);
  if (slashIndex === -1) return null;
  return key.slice(INBOUND_JSON_PACK_VIRTUAL_ROOT.length, slashIndex);
};

interface RegisteredInboundPack {
  readonly session: InboundJsonOffloadSession;
  readonly packKey: string;
}

// Connection-scoped `FileStore` overlay routing retained turn-pack virtual keys
// to their owning `PackFileStore` and other keys to `underlyingFileStore`.
// Renews staged `spilled_files` leases while packs stay live so scheduled
// collection does not reap active packs on long-lived connections.
export class ConnectionInboundPackPool {
  private readonly packs = new Map<string, RegisteredInboundPack>();
  private readonly retiring = new Set<string>();
  private leaseTimer: ReturnType<typeof setInterval> | null = null;
  readonly fileStore: FileStore;

  constructor(private readonly options: {
    readonly repo: Repo;
    readonly underlyingFileStore: FileStore;
  }) {
    const resolveReadTarget = (key: string): FileStore | null => {
      const packId = packIdFromVirtualKey(key);
      if (packId === null) return options.underlyingFileStore;
      return this.packs.get(packId)?.session.fileStore ?? null;
    };
    this.fileStore = {
      put: async (key, body) => {
        if (packIdFromVirtualKey(key) !== null) {
          throw new Error(`ConnectionInboundPackPool: virtual pack keys are read-only (${key})`);
        }
        await options.underlyingFileStore.put(key, body);
      },
      putStream: async (key, body) => {
        if (packIdFromVirtualKey(key) !== null) {
          throw new Error(`ConnectionInboundPackPool: virtual pack keys are read-only (${key})`);
        }
        await options.underlyingFileStore.putStream(key, body);
      },
      get: async (key, range?: FileStoreByteRange) => {
        const target = resolveReadTarget(key);
        if (target === null) return null;
        return range === undefined ? await target.get(key) : await target.get(key, range);
      },
      getStream: async (key, range?: FileStoreByteRange) => {
        const target = resolveReadTarget(key);
        if (target === null) return null;
        return range === undefined ? await target.getStream(key) : await target.getStream(key, range);
      },
      deleteKeys: async keys => {
        for (const key of keys) {
          if (packIdFromVirtualKey(key) !== null) {
            throw new Error(`ConnectionInboundPackPool: virtual pack keys cannot be deleted individually (${key})`);
          }
        }
        await options.underlyingFileStore.deleteKeys(keys);
      },
    };
  }

  get size(): number {
    return this.packs.size;
  }

  register(session: InboundJsonOffloadSession): void {
    const packKey = session.getPackFileKey();
    if (packKey === null) {
      throw new Error(`ConnectionInboundPackPool: cannot register uncommitted pack (${session.packId})`);
    }
    this.packs.set(session.packId, { session, packKey });
    this.ensureLeaseTimer();
  }

  retireUnreferencedPackIds(retainedBlobKeys: ReadonlySet<string>): string[] {
    const keepPackIds = new Set<string>();
    for (const key of retainedBlobKeys) {
      const packId = packIdFromVirtualKey(key);
      if (packId !== null) keepPackIds.add(packId);
    }
    const toRetire: string[] = [];
    for (const packId of this.packs.keys()) {
      if (keepPackIds.has(packId) || this.retiring.has(packId)) continue;
      this.retiring.add(packId);
      toRetire.push(packId);
    }
    return toRetire;
  }

  async discardPacks(packIds: readonly string[], reason?: unknown): Promise<void> {
    const sessions: InboundJsonOffloadSession[] = [];
    for (const packId of packIds) {
      this.retiring.delete(packId);
      const entry = this.packs.get(packId);
      if (entry === undefined) {
        throw new Error(`ConnectionInboundPackPool: unknown pack id (${packId})`);
      }
      this.packs.delete(packId);
      sessions.push(entry.session);
    }
    if (this.packs.size === 0) this.clearLeaseTimer();
    await Promise.all(sessions.map(session => session.discard(reason)));
  }

  async discardAll(reason?: unknown): Promise<void> {
    this.clearLeaseTimer();
    const sessions = [...this.packs.values()].map(entry => entry.session);
    this.packs.clear();
    this.retiring.clear();
    if (sessions.length === 0) return;
    await Promise.all(sessions.map(session => session.discard(reason)));
  }

  private ensureLeaseTimer(): void {
    if (this.leaseTimer !== null) return;
    this.leaseTimer = setInterval(() => {
      void this.renewActiveLeases();
    }, PACK_LEASE_RENEW_INTERVAL_MS);
  }

  private clearLeaseTimer(): void {
    if (this.leaseTimer === null) return;
    clearInterval(this.leaseTimer);
    this.leaseTimer = null;
  }

  private async renewActiveLeases(): Promise<void> {
    const activeKeys: string[] = [];
    for (const [packId, entry] of this.packs) {
      if (this.retiring.has(packId)) continue;
      activeKeys.push(entry.packKey);
    }
    if (activeKeys.length === 0) return;
    try {
      await this.options.repo.spilledFiles.renewStagedInboundPacks(
        activeKeys,
        Date.now() + SPILLED_FILE_STAGE_GRACE_MS,
      );
    } catch (error) {
      console.error('[inbound-offload] pack lease renewal failed:', error);
    }
  }
}
