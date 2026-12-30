import { responsesContentHasherFor, type GatewayAuth } from '../../pipelines/common/index.ts';
import {
  createMultipartStreamParser,
  type MultipartStreamParser,
} from './multipart.ts';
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

// Body gate keeps smaller bodies in memory with zero storage I/O; leaf
// threshold targets large embedded media, text, and multipart file uploads
// while keeping ordinary fields inline. Every spilled leaf in one HTTP request
// or WebSocket turn streams sequentially into a single pack object so
// multi-blob payloads incur one staging row and one storage object write.
export const INBOUND_OFFLOAD_BODY_THRESHOLD_BYTES = 4 * 1024 * 1024;
const INBOUND_OFFLOAD_LEAF_THRESHOLD_BYTES = 128 * 1024;
const INBOUND_PACK_FILE_ROOT = 'inbound-packs/v1/';
const INBOUND_PACK_VIRTUAL_ROOT = `${INBOUND_PACK_FILE_ROOT}virtual/`;

// WebSocket packs remain usable across multi-turn connections for 3 hours,
// while `spilled_files.collect_after` waits 4 hours so any turn admitted right
// before the 3-hour cutoff retains a full 1-hour drain buffer (matching HTTP's
// `SPILLED_FILE_STAGE_GRACE_MS`) before scheduled GC can reap the pack.
export const WEBSOCKET_INBOUND_PACK_MAX_AGE_MS = 3 * 60 * 60 * 1000;
export const WEBSOCKET_INBOUND_PACK_STAGE_GRACE_MS =
  WEBSOCKET_INBOUND_PACK_MAX_AGE_MS + SPILLED_FILE_STAGE_GRACE_MS;

const textEncoder = new TextEncoder();

export const isInboundOffloadEnabled = async (repo: Repo): Promise<boolean> => {
  const settings = await repo.siteSettings.get();
  return settings.offloadLargeRequestFields ?? defaultOffloadLargeRequestFields(getRuntimeKind());
};

export class InboundOffloadSession {
  readonly packId = crypto.randomUUID();
  private readonly virtualPrefix: string;
  private sequence = 0;
  private stagedAt: number | null = null;
  readonly fileStore: PackFileStore;

  constructor(
    private readonly apiKeyId: string,
    private readonly repo: Repo,
    private readonly underlyingFileStore: FileStore,
    private readonly stageGraceMs: number = SPILLED_FILE_STAGE_GRACE_MS,
  ) {
    this.virtualPrefix = `${INBOUND_PACK_VIRTUAL_ROOT}${this.packId}/`;
    this.fileStore = new PackFileStore({
      underlying: underlyingFileStore,
      virtualKeyPrefix: this.virtualPrefix,
      allocatePackFileKey: () => this.allocatePackFileKey(),
    });
  }

  private async allocatePackFileKey(): Promise<string> {
    const apiKeyHash = await sha256Hex(textEncoder.encode(this.apiKeyId));
    const fileKey = `${INBOUND_PACK_FILE_ROOT}${apiKeyHash}/${this.packId}.pack`;
    const now = Date.now();
    await this.repo.spilledFiles.stageInboundPack(
      fileKey,
      this.apiKeyId,
      this.packId,
      now + this.stageGraceMs,
    );
    this.stagedAt = now;
    return fileKey;
  }

  getPackFileKey(): string | null {
    return this.fileStore.getPackFileKey();
  }

  getStagedAt(): number | null {
    return this.stagedAt;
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
  readonly session: InboundOffloadSession;
  readonly spillSchema: JsonSpillSchema;
  readonly auth: GatewayAuth;
  readonly signal: AbortSignal;
}): JsonSpillStreamParser => createJsonSpillStreamParser({
  fileStore: options.session.fileStore,
  allocateFileKey: encoding => options.session.allocateVirtualKey(encoding),
  spillSchema: options.spillSchema,
  createTextHasher: () => responsesContentHasherFor(options.auth).createBlobTextHasher(),
  thresholdBytes: INBOUND_OFFLOAD_LEAF_THRESHOLD_BYTES,
  signal: options.signal,
});

export const createInboundMultipartStreamParser = (options: {
  readonly session: InboundOffloadSession;
  readonly contentType: string;
  readonly signal: AbortSignal;
}): MultipartStreamParser => createMultipartStreamParser({
  contentType: options.contentType,
  signal: options.signal,
  offload: {
    fileStore: options.session.fileStore,
    allocateFileKey: encoding => options.session.allocateVirtualKey(encoding),
    thresholdBytes: INBOUND_OFFLOAD_LEAF_THRESHOLD_BYTES,
  },
});

const packIdFromVirtualKey = (key: string): string | null => {
  if (!key.startsWith(INBOUND_PACK_VIRTUAL_ROOT)) return null;
  const slashIndex = key.indexOf('/', INBOUND_PACK_VIRTUAL_ROOT.length);
  if (slashIndex === -1) return null;
  return key.slice(INBOUND_PACK_VIRTUAL_ROOT.length, slashIndex);
};

interface RegisteredInboundPack {
  readonly session: InboundOffloadSession;
  readonly usableUntil: number;
}

// Connection-scoped `FileStore` overlay routing retained turn-pack virtual keys
// to their owning `PackFileStore` and other keys to `underlyingFileStore`,
// tracking per-pack usable lifetimes so turns referencing expired packs fail
// before dialing upstream.
export class ConnectionInboundPackPool {
  private readonly packs = new Map<string, RegisteredInboundPack>();
  private readonly retiring = new Set<string>();
  readonly fileStore: FileStore;

  constructor(underlyingFileStore: FileStore) {
    const resolveReadTarget = (key: string): FileStore | null => {
      const packId = packIdFromVirtualKey(key);
      if (packId === null) return underlyingFileStore;
      return this.packs.get(packId)?.session.fileStore ?? null;
    };
    this.fileStore = {
      put: async (key, body) => {
        if (packIdFromVirtualKey(key) !== null) {
          throw new Error(`ConnectionInboundPackPool: virtual pack keys are read-only (${key})`);
        }
        await underlyingFileStore.put(key, body);
      },
      putStream: async (key, body) => {
        if (packIdFromVirtualKey(key) !== null) {
          throw new Error(`ConnectionInboundPackPool: virtual pack keys are read-only (${key})`);
        }
        await underlyingFileStore.putStream(key, body);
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
        await underlyingFileStore.deleteKeys(keys);
      },
    };
  }

  get size(): number {
    return this.packs.size;
  }

  register(session: InboundOffloadSession): void {
    const stagedAt = session.getStagedAt();
    if (session.getPackFileKey() === null || stagedAt === null) {
      throw new Error(`ConnectionInboundPackPool: cannot register uncommitted pack (${session.packId})`);
    }
    this.packs.set(session.packId, {
      session,
      usableUntil: stagedAt + WEBSOCKET_INBOUND_PACK_MAX_AGE_MS,
    });
  }

  hasExpiredPack(blobKeys: ReadonlySet<string>, now: number = Date.now()): boolean {
    for (const key of blobKeys) {
      const packId = packIdFromVirtualKey(key);
      if (packId === null) continue;
      const entry = this.packs.get(packId);
      if (entry === undefined || this.retiring.has(packId) || now >= entry.usableUntil) {
        return true;
      }
    }
    return false;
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
    const sessions: InboundOffloadSession[] = [];
    for (const packId of packIds) {
      this.retiring.delete(packId);
      const entry = this.packs.get(packId);
      if (entry === undefined) {
        throw new Error(`ConnectionInboundPackPool: unknown pack id (${packId})`);
      }
      this.packs.delete(packId);
      sessions.push(entry.session);
    }
    await Promise.all(sessions.map(session => session.discard(reason)));
  }

  async discardAll(reason?: unknown): Promise<void> {
    const sessions = [...this.packs.values()].map(entry => entry.session);
    this.packs.clear();
    this.retiring.clear();
    if (sessions.length === 0) return;
    await Promise.all(sessions.map(session => session.discard(reason)));
  }
}
