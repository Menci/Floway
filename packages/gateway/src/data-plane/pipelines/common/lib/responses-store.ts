import {
  assertSameStoredOpenAIResponsesItem,
  cloneStoredOpenAIResponsesItem,
  cloneStoredOpenAIResponsesSnapshot,
  compareOpenAIResponsesItemsByFreshness,
  scopedOpenAIResponsesKey,
} from '../../../../repo/openai-responses-clone.ts';
import { hashOpenAIResponsesJson } from '../../../../repo/openai-responses-hash.ts';
import { openaiResponsesStateCutoff, quantizeOpenAIResponsesRefreshedAt } from '../../../../repo/openai-responses-retention.ts';
import type { ApiKey, Repo, StoredOpenAIResponsesItem, StoredOpenAIResponsesSnapshot } from '../../../../repo/types.ts';
import { encodeHex } from '@floway-dev/protocols/common';
import type { CanonicalOpenAIResponsesInputItem } from '@floway-dev/protocols/openai-responses';

export const openaiResponsesItemId = (item: object): string | null => {
  const id = 'id' in item ? item.id : undefined;
  return typeof id === 'string' && id.length > 0 ? id : null;
};

export const hashOpenAIResponsesItem = async (item: unknown): Promise<string> =>
  await hashOpenAIResponsesJson(item);

export const createOpenAIResponsesStorageKey = (): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return `stored_${encodeHex(bytes)}`;
};

interface OpenAIResponsesStatefulItemLookup {
  readonly apiKeyId: string;
  readonly ids: readonly string[];
  readonly itemHashes: readonly string[];
}

interface OpenAIResponsesStatefulBacking {
  lookupItems(query: OpenAIResponsesStatefulItemLookup): Promise<StoredOpenAIResponsesItem[]>;
  insertItems(items: readonly StoredOpenAIResponsesItem[]): Promise<void>;
  refreshItems(items: readonly StoredOpenAIResponsesItem[], refreshedAt: number): Promise<void>;
  lookupSnapshot(apiKeyId: string, id: string): Promise<StoredOpenAIResponsesSnapshot | null>;
  insertSnapshot(snapshot: StoredOpenAIResponsesSnapshot): Promise<void>;
}

interface LayeredOpenAIResponsesStatefulStoreOptions {
  readonly apiKeyId: string;
  readonly reads: readonly OpenAIResponsesStatefulBacking[];
  readonly writes: readonly OpenAIResponsesStatefulBacking[];
}

type OpenAIResponsesSnapshotMode = 'append' | 'replace';

export interface OpenAIResponsesStatefulStore {
  readonly apiKeyId: string;
  readonly writesState: boolean;
  loadSnapshot(id: string): Promise<StoredOpenAIResponsesSnapshot | null>;
  loadInputItems(sourceItems: readonly CanonicalOpenAIResponsesInputItem[], inputItemsToStage: readonly CanonicalOpenAIResponsesInputItem[]): Promise<void>;
  getItemById(id: string): StoredOpenAIResponsesItem | undefined;
  stageInputItems(items: readonly CanonicalOpenAIResponsesInputItem[]): Promise<void>;
  persistOutputItem(row: StoredOpenAIResponsesItem): Promise<void>;
  commitSnapshot(responseId: string, mode: OpenAIResponsesSnapshotMode, outputItemIds: readonly string[]): Promise<void>;
}

export class LayeredOpenAIResponsesStatefulStore implements OpenAIResponsesStatefulStore {
  private readonly loadedItems = new Map<string, StoredOpenAIResponsesItem>();
  private readonly loadedByItemHash = new Map<string, StoredOpenAIResponsesItem>();
  private readonly stagedInputItemIds: string[] = [];
  private previousSnapshotItemIds: string[] = [];
  private readonly committedItemIds = new Set<string>();
  private readonly inputItemHashes = new WeakMap<CanonicalOpenAIResponsesInputItem, string>();

  constructor(private readonly options: LayeredOpenAIResponsesStatefulStoreOptions) {}

  get apiKeyId(): string {
    return this.options.apiKeyId;
  }

  get writesState(): boolean {
    return this.options.writes.length > 0;
  }

  async loadSnapshot(id: string): Promise<StoredOpenAIResponsesSnapshot | null> {
    for (const backing of this.options.reads) {
      const snapshot = await backing.lookupSnapshot(this.apiKeyId, id);
      if (snapshot === null) continue;
      await this.loadItems({ ids: snapshot.itemIds, itemHashes: [] });
      if (!snapshot.itemIds.every(itemId => this.loadedItems.has(itemId))) continue;
      if (this.options.writes.length > 0) {
        const refreshedAt = quantizeOpenAIResponsesRefreshedAt(Date.now());
        const items = snapshot.itemIds.map(itemId => this.loadedItems.get(itemId)!);
        await this.commitItems(items);
        const staleItems = items.filter(item => item.refreshedAt < refreshedAt);
        await Promise.all(this.options.writes.map(async write => {
          if (staleItems.length > 0) await write.refreshItems(staleItems, refreshedAt);
          await write.insertSnapshot({ ...snapshot, refreshedAt });
        }));
        for (const item of items) {
          if (item.refreshedAt < refreshedAt) item.refreshedAt = refreshedAt;
        }
        if (snapshot.refreshedAt < refreshedAt) snapshot.refreshedAt = refreshedAt;
      }
      this.previousSnapshotItemIds = [...snapshot.itemIds];
      return cloneStoredOpenAIResponsesSnapshot(snapshot);
    }
    return null;
  }

  async loadInputItems(
    sourceItems: readonly CanonicalOpenAIResponsesInputItem[],
    inputItemsToStage: readonly CanonicalOpenAIResponsesInputItem[],
  ): Promise<void> {
    const ids = new Set<string>();
    for (const item of sourceItems) {
      const id = openaiResponsesItemId(item);
      if (id !== null) ids.add(id);
    }
    const itemHashes = new Set<string>();
    for (const item of this.writesState ? inputItemsToStage : []) {
      if (item.type === 'item_reference' || item.type === 'compaction_trigger') continue;
      if (openaiResponsesItemId(item) !== null) continue;
      itemHashes.add(await this.hashInputItem(item));
    }
    await this.loadItems({ ids: [...ids], itemHashes: [...itemHashes] });
  }

  getItemById(id: string): StoredOpenAIResponsesItem | undefined {
    const row = this.loadedItems.get(id);
    return row === undefined ? undefined : cloneStoredOpenAIResponsesItem(row);
  }

  async stageInputItems(items: readonly CanonicalOpenAIResponsesInputItem[]): Promise<void> {
    if (!this.writesState) return;
    for (const item of items) await this.stageInputItem(item);
  }

  async persistOutputItem(row: StoredOpenAIResponsesItem): Promise<void> {
    if (!this.writesState) return;
    const cloned = cloneStoredOpenAIResponsesItem({
      ...row,
      refreshedAt: quantizeOpenAIResponsesRefreshedAt(row.refreshedAt),
    });
    await this.commitItems([cloned]);
    this.rememberItem(cloned);
  }

  async commitSnapshot(responseId: string, mode: OpenAIResponsesSnapshotMode, outputItemIds: readonly string[]): Promise<void> {
    if (this.options.writes.length === 0) return;
    const itemIds = mode === 'replace'
      ? [...outputItemIds]
      : [...this.previousSnapshotItemIds, ...this.stagedInputItemIds, ...outputItemIds];
    if (itemIds.length === 0) return;
    const uniqueRows = [...new Set(itemIds)].map(id => {
      const row = this.loadedItems.get(id);
      if (row === undefined) throw new Error(`OpenAI Responses snapshot item disappeared before commit: ${id}`);
      return row;
    });
    await this.commitItems(uniqueRows);
    const refreshedAt = quantizeOpenAIResponsesRefreshedAt(Date.now());
    const staleRows = uniqueRows.filter(row => row.refreshedAt < refreshedAt);
    if (staleRows.length > 0) {
      await Promise.all(this.options.writes.map(write => write.refreshItems(staleRows, refreshedAt)));
      for (const row of staleRows) {
        if (row.refreshedAt < refreshedAt) row.refreshedAt = refreshedAt;
      }
    }
    const snapshotRefreshedAt = Math.min(...uniqueRows.map(row => row.refreshedAt));
    const snapshot: StoredOpenAIResponsesSnapshot = {
      id: responseId,
      apiKeyId: this.apiKeyId,
      itemIds,
      refreshedAt: snapshotRefreshedAt,
    };
    await Promise.all(this.options.writes.map(write => write.insertSnapshot(snapshot)));
  }

  private async loadItems(query: { ids: readonly string[]; itemHashes: readonly string[] }): Promise<void> {
    let ids = query.ids.filter(id => !this.loadedItems.has(id));
    for (const backing of this.options.reads) {
      if (ids.length === 0 && query.itemHashes.length === 0) return;
      const results = await backing.lookupItems({ apiKeyId: this.apiKeyId, ids, itemHashes: query.itemHashes });
      for (const item of results) this.rememberItem(item);
      ids = ids.filter(id => !this.loadedItems.has(id));
    }
  }

  private async stageInputItem(item: CanonicalOpenAIResponsesInputItem): Promise<void> {
    if (item.type === 'compaction_trigger') return;
    if (item.type === 'item_reference') {
      const row = this.loadedItems.get(item.id);
      if (row === undefined) throw new Error(`Cannot stage unresolved OpenAI Responses item_reference id=${item.id}`);
      this.stagedInputItemIds.push(row.id);
      return;
    }

    const id = openaiResponsesItemId(item);
    if (id !== null) {
      const row = this.loadedItems.get(id);
      if (row !== undefined) {
        this.stagedInputItemIds.push(row.id);
        return;
      }

      const created: StoredOpenAIResponsesItem = {
        id,
        apiKeyId: this.apiKeyId,
        payload: { item },
        itemHash: await this.hashInputItem(item),
        refreshedAt: quantizeOpenAIResponsesRefreshedAt(Date.now()),
      };
      this.stagedInputItemIds.push(id);
      this.rememberItem(created);
      return;
    }

    const itemHash = await this.hashInputItem(item);
    const existing = this.loadedByItemHash.get(itemHash);
    if (existing !== undefined) {
      this.stagedInputItemIds.push(existing.id);
      return;
    }

    const row: StoredOpenAIResponsesItem = {
      id: createOpenAIResponsesStorageKey(),
      apiKeyId: this.apiKeyId,
      payload: { item },
      itemHash,
      refreshedAt: quantizeOpenAIResponsesRefreshedAt(Date.now()),
    };
    this.stagedInputItemIds.push(row.id);
    this.rememberItem(row);
  }

  private async hashInputItem(item: CanonicalOpenAIResponsesInputItem): Promise<string> {
    const cached = this.inputItemHashes.get(item);
    if (cached !== undefined) return cached;
    const hash = await hashOpenAIResponsesItem(item);
    this.inputItemHashes.set(item, hash);
    return hash;
  }

  private rememberItem(row: StoredOpenAIResponsesItem): void {
    const cloned = cloneStoredOpenAIResponsesItem(row);
    const existing = this.loadedItems.get(cloned.id);
    if (existing !== undefined && existing.refreshedAt >= cloned.refreshedAt) return;
    this.loadedItems.set(cloned.id, cloned);
    const byHash = this.loadedByItemHash.get(cloned.itemHash);
    if (byHash === undefined || compareOpenAIResponsesItemsByFreshness(cloned, byHash) < 0) {
      this.loadedByItemHash.set(cloned.itemHash, cloned);
    }
  }

  private async commitItems(rows: readonly StoredOpenAIResponsesItem[]): Promise<void> {
    const pending = rows.flatMap(row => {
      if (!this.committedItemIds.has(row.id)) return [row];
      const committed = this.loadedItems.get(row.id);
      if (committed === undefined) throw new Error(`Committed OpenAI Responses item disappeared from request state: ${row.id}`);
      assertSameStoredOpenAIResponsesItem(row, committed);
      return [];
    });
    if (pending.length === 0) return;
    for (const write of this.options.writes) await write.insertItems(pending);
    for (const row of pending) this.committedItemIds.add(row.id);
  }
}

export class RepoOpenAIResponsesStatefulBacking implements OpenAIResponsesStatefulBacking {
  private readonly earliestVisibleCutoff: number;

  constructor(
    private readonly repo: Pick<Repo, 'openaiResponsesItems' | 'openaiResponsesSnapshots'>,
    requestStartedAt: number,
    retentionSeconds: number,
  ) {
    this.earliestVisibleCutoff = openaiResponsesStateCutoff(requestStartedAt, retentionSeconds);
  }

  async lookupItems(query: OpenAIResponsesStatefulItemLookup): Promise<StoredOpenAIResponsesItem[]> {
    const [byId, byItemHash] = await Promise.all([
      this.repo.openaiResponsesItems.lookupMany(query.apiKeyId, query.ids, this.earliestVisibleCutoff),
      this.repo.openaiResponsesItems.lookupManyByItemHash(query.apiKeyId, query.itemHashes, this.earliestVisibleCutoff),
    ]);
    const rows = new Map<string, StoredOpenAIResponsesItem>();
    for (const row of [...byId, ...byItemHash]) rows.set(scopedOpenAIResponsesKey(row.apiKeyId, row.id), row);
    return [...rows.values()];
  }

  async insertItems(items: readonly StoredOpenAIResponsesItem[]): Promise<void> {
    await this.repo.openaiResponsesItems.insertMany(items, this.earliestVisibleCutoff);
  }

  async refreshItems(items: readonly StoredOpenAIResponsesItem[], refreshedAt: number): Promise<void> {
    await this.repo.openaiResponsesItems.refreshMany(items, refreshedAt, this.earliestVisibleCutoff);
  }

  async lookupSnapshot(apiKeyId: string, id: string): Promise<StoredOpenAIResponsesSnapshot | null> {
    return await this.repo.openaiResponsesSnapshots.lookup(apiKeyId, id, this.earliestVisibleCutoff);
  }

  async insertSnapshot(snapshot: StoredOpenAIResponsesSnapshot): Promise<void> {
    await this.repo.openaiResponsesSnapshots.insert(snapshot);
  }
}

const DEFAULT_MAX_MEMORY_SNAPSHOTS = 128;
const DEFAULT_MAX_MEMORY_ITEMS = 4_096;

export interface MemoryOpenAIResponsesStatefulBackingOptions {
  readonly maxSnapshots?: number;
  readonly maxItems?: number;
}

const touchEntry = <V>(map: Map<string, V>, key: string, value: V): void => {
  map.delete(key);
  map.set(key, value);
};

export class MemoryOpenAIResponsesStatefulBacking implements OpenAIResponsesStatefulBacking {
  private readonly items = new Map<string, StoredOpenAIResponsesItem>();
  private readonly snapshots = new Map<string, StoredOpenAIResponsesSnapshot>();
  private readonly maxSnapshots: number;
  private readonly maxItems: number;

  constructor(options?: MemoryOpenAIResponsesStatefulBackingOptions) {
    const maxSnapshots = options?.maxSnapshots ?? DEFAULT_MAX_MEMORY_SNAPSHOTS;
    const maxItems = options?.maxItems ?? DEFAULT_MAX_MEMORY_ITEMS;
    if (!Number.isInteger(maxSnapshots) || maxSnapshots < 1) {
      throw new RangeError(`maxSnapshots must be a positive integer, got ${maxSnapshots}`);
    }
    if (!Number.isInteger(maxItems) || maxItems < 1) {
      throw new RangeError(`maxItems must be a positive integer, got ${maxItems}`);
    }
    this.maxSnapshots = maxSnapshots;
    this.maxItems = maxItems;
  }

  lookupItems(query: OpenAIResponsesStatefulItemLookup): Promise<StoredOpenAIResponsesItem[]> {
    const ids = new Set(query.ids);
    const hashes = new Set(query.itemHashes);
    const matched: StoredOpenAIResponsesItem[] = [];
    for (const [key, row] of [...this.items.entries()]) {
      if (row.apiKeyId === query.apiKeyId && (ids.has(row.id) || hashes.has(row.itemHash))) {
        touchEntry(this.items, key, row);
        matched.push(cloneStoredOpenAIResponsesItem(row));
      }
    }
    return Promise.resolve(matched.toSorted(compareOpenAIResponsesItemsByFreshness));
  }

  async insertItems(items: readonly StoredOpenAIResponsesItem[]): Promise<void> {
    const quantizedItems = items.map(item => ({
      ...item,
      refreshedAt: quantizeOpenAIResponsesRefreshedAt(item.refreshedAt),
    }));
    const pending = new Map<string, StoredOpenAIResponsesItem>();
    const touchedKeys = new Set<string>();
    for (const item of quantizedItems) {
      const key = scopedOpenAIResponsesKey(item.apiKeyId, item.id);
      touchedKeys.add(key);
      const existing = pending.get(key) ?? this.items.get(key);
      if (existing !== undefined) assertSameStoredOpenAIResponsesItem(item, existing);
      else pending.set(key, item);
    }
    for (const [key, item] of pending) touchEntry(this.items, key, cloneStoredOpenAIResponsesItem(item));
    for (const item of quantizedItems) {
      const key = scopedOpenAIResponsesKey(item.apiKeyId, item.id);
      const stored = this.items.get(key)!;
      if (stored.refreshedAt < item.refreshedAt) stored.refreshedAt = item.refreshedAt;
      touchEntry(this.items, key, stored);
    }
    this.pruneItems(touchedKeys);
  }

  async refreshItems(items: readonly StoredOpenAIResponsesItem[], refreshedAt: number): Promise<void> {
    const quantizedRefreshedAt = quantizeOpenAIResponsesRefreshedAt(refreshedAt);
    const keys = items.map(item => scopedOpenAIResponsesKey(item.apiKeyId, item.id));
    const existing = keys.map(key => this.items.get(key));
    const missingIndex = existing.findIndex(item => item === undefined);
    if (missingIndex !== -1) {
      throw new Error(`OpenAI Responses item disappeared before retention refresh: ${items[missingIndex]!.id}`);
    }
    for (let index = 0; index < existing.length; index += 1) {
      const row = existing[index]!;
      assertSameStoredOpenAIResponsesItem(items[index]!, row);
      if (row.refreshedAt < quantizedRefreshedAt) row.refreshedAt = quantizedRefreshedAt;
      touchEntry(this.items, keys[index]!, row);
    }
  }

  lookupSnapshot(apiKeyId: string, id: string): Promise<StoredOpenAIResponsesSnapshot | null> {
    const key = scopedOpenAIResponsesKey(apiKeyId, id);
    const snapshot = this.snapshots.get(key);
    if (snapshot === undefined) return Promise.resolve(null);
    touchEntry(this.snapshots, key, snapshot);
    for (const itemId of snapshot.itemIds) {
      const itemKey = scopedOpenAIResponsesKey(snapshot.apiKeyId, itemId);
      const row = this.items.get(itemKey);
      if (row !== undefined) touchEntry(this.items, itemKey, row);
    }
    return Promise.resolve(cloneStoredOpenAIResponsesSnapshot(snapshot));
  }

  insertSnapshot(snapshot: StoredOpenAIResponsesSnapshot): Promise<void> {
    const quantized = {
      ...snapshot,
      refreshedAt: quantizeOpenAIResponsesRefreshedAt(snapshot.refreshedAt),
    };
    const key = scopedOpenAIResponsesKey(quantized.apiKeyId, quantized.id);
    if (!quantized.itemIds.every(itemId => this.items.has(scopedOpenAIResponsesKey(quantized.apiKeyId, itemId)))) {
      this.snapshots.delete(key);
      return Promise.resolve();
    }
    for (const itemId of quantized.itemIds) {
      const itemKey = scopedOpenAIResponsesKey(quantized.apiKeyId, itemId);
      touchEntry(this.items, itemKey, this.items.get(itemKey)!);
    }
    const existing = this.snapshots.get(key);
    if (existing === undefined || quantized.refreshedAt > existing.refreshedAt) {
      touchEntry(this.snapshots, key, cloneStoredOpenAIResponsesSnapshot(quantized));
    } else {
      touchEntry(this.snapshots, key, existing);
    }
    while (this.snapshots.size > this.maxSnapshots) {
      const oldest = this.snapshots.keys().next();
      if (oldest.done) break;
      this.snapshots.delete(oldest.value);
    }
    this.pruneItems(new Set(), key);
    return Promise.resolve();
  }

  // https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/src/specifications/2026-04-24.mdx#L127
  evictSnapshot(apiKeyId: string, id: string): void {
    this.snapshots.delete(scopedOpenAIResponsesKey(apiKeyId, id));
    this.pruneItems(new Set());
  }

  private pruneItems(protectedKeys: ReadonlySet<string>, protectedSnapshotKey?: string): void {
    if (this.items.size <= this.maxItems) return;

    const snapshotsByItem = new Map<string, Set<string>>();
    for (const [snapKey, snapshot] of this.snapshots.entries()) {
      for (const itemId of new Set(snapshot.itemIds)) {
        const itemKey = scopedOpenAIResponsesKey(snapshot.apiKeyId, itemId);
        let owners = snapshotsByItem.get(itemKey);
        if (owners === undefined) {
          owners = new Set<string>();
          snapshotsByItem.set(itemKey, owners);
        }
        owners.add(snapKey);
      }
    }

    const evictItem = (itemKey: string): void => {
      this.items.delete(itemKey);
      const owners = snapshotsByItem.get(itemKey);
      if (owners !== undefined) {
        for (const snapKey of owners) this.snapshots.delete(snapKey);
      }
    };

    // Evict strictly in LRU order so uncommitted items from the active turn
    // survive ahead of older committed snapshots while keeping every retained
    // snapshot referentially intact.
    for (const itemKey of [...this.items.keys()]) {
      if (this.items.size <= this.maxItems) return;
      if (protectedKeys.has(itemKey)) continue;
      if (protectedSnapshotKey !== undefined && snapshotsByItem.get(itemKey)?.has(protectedSnapshotKey)) continue;
      evictItem(itemKey);
    }

    for (const itemKey of [...this.items.keys()]) {
      if (this.items.size <= this.maxItems) return;
      evictItem(itemKey);
    }
  }
}

type OpenAIResponsesStatePolicy = Pick<ApiKey, 'id' | 'openaiResponsesRetentionSeconds'>;

const createDurableBacking = (
  repo: Pick<Repo, 'openaiResponsesItems' | 'openaiResponsesSnapshots'>,
  apiKey: OpenAIResponsesStatePolicy,
  requestStartedAt: number,
): RepoOpenAIResponsesStatefulBacking | null =>
  apiKey.openaiResponsesRetentionSeconds === 0
    ? null
    : new RepoOpenAIResponsesStatefulBacking(repo, requestStartedAt, apiKey.openaiResponsesRetentionSeconds);

export const createOpenAIResponsesHttpStore = (
  repo: Pick<Repo, 'openaiResponsesItems' | 'openaiResponsesSnapshots'>,
  apiKey: OpenAIResponsesStatePolicy,
  requestStartedAt: number,
  store: boolean | undefined,
): OpenAIResponsesStatefulStore => {
  const durable = createDurableBacking(repo, apiKey, requestStartedAt);
  return new LayeredOpenAIResponsesStatefulStore({
    apiKeyId: apiKey.id,
    reads: durable === null ? [] : [durable],
    writes: durable === null || store === false ? [] : [durable],
  });
};

export const createOpenAIResponsesWsSession = (
  repo: Pick<Repo, 'openaiResponsesItems' | 'openaiResponsesSnapshots'>,
): {
  createStore(apiKey: OpenAIResponsesStatePolicy, requestStartedAt: number, store: boolean | undefined): OpenAIResponsesStatefulStore;
  evictSnapshot(apiKeyId: string, id: string): void;
} => {
  // https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/src/specifications/2026-04-24.mdx#L125
  const local = new MemoryOpenAIResponsesStatefulBacking();
  return {
    createStore(apiKey: OpenAIResponsesStatePolicy, requestStartedAt: number, store: boolean | undefined): OpenAIResponsesStatefulStore {
      const durable = createDurableBacking(repo, apiKey, requestStartedAt);
      const writes = store === false || durable === null ? [local] : [local, durable];
      return new LayeredOpenAIResponsesStatefulStore({
        apiKeyId: apiKey.id,
        reads: durable === null ? [local] : [local, durable],
        writes,
      });
    },
    evictSnapshot(apiKeyId: string, id: string): void {
      local.evictSnapshot(apiKeyId, id);
    },
  };
};
