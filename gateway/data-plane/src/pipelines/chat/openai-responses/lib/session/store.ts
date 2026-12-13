import { createOpenAIResponsesStorageKey, hashOpenAIResponsesItem, openaiResponsesItemId } from '../items.ts';
import {
  assertSameStoredOpenAIResponsesItem,
  cloneStoredOpenAIResponsesItem,
  cloneStoredOpenAIResponsesSnapshot,
  compareOpenAIResponsesItemsByFreshness,
  scopedOpenAIResponsesKey,

  openaiResponsesStateCutoff,
  quantizeOpenAIResponsesRefreshedAt,
} from '@floway-dev/gateway-repo';
import type {
  Repo,
  StoredOpenAIResponsesItem,
  StoredOpenAIResponsesSnapshot,
} from '@floway-dev/gateway-repo';
import type { PolyHashKey } from '@floway-dev/poly-hash';
import type { TextValue } from '@floway-dev/protocols/common';
import type {
  CanonicalOpenAIResponsesInputItem,
  CanonicalOpenAIResponsesPayload,
} from '@floway-dev/protocols/openai-responses';

interface OpenAIResponsesStatefulItemLookup {
  readonly apiKeyId: string;
  readonly ids: readonly string[];
  readonly itemHashes: readonly string[];
}

interface OpenAIResponsesStatefulBacking {
  readonly durable: boolean;
  lookupItems(query: OpenAIResponsesStatefulItemLookup): Promise<StoredOpenAIResponsesItem[]>;
  insertItems(items: readonly StoredOpenAIResponsesItem[], polyHashKey: PolyHashKey): Promise<void>;
  refreshItems(items: readonly StoredOpenAIResponsesItem[], refreshedAt: number, polyHashKey: PolyHashKey): Promise<void>;
  verifyItemsExist(
    apiKeyId: string,
    ids: readonly string[],
  ): Promise<{ readonly minRefreshedAt: number } | null>;
  refreshItemsByIds(
    apiKeyId: string,
    ids: readonly string[],
    refreshedAt: number,
  ): Promise<{ readonly minRefreshedAt: number } | null>;
  lookupSnapshot(apiKeyId: string, id: string): Promise<StoredOpenAIResponsesSnapshot | null>;
  insertSnapshot(snapshot: StoredOpenAIResponsesSnapshot): Promise<void>;
}

interface LayeredOpenAIResponsesStatefulStoreOptions {
  readonly apiKeyId: string;
  readonly polyHashKey: PolyHashKey;
  readonly reads: readonly OpenAIResponsesStatefulBacking[];
  readonly writes: readonly OpenAIResponsesStatefulBacking[];
}

type OpenAIResponsesSnapshotMode = 'append' | 'replace';

export type PrepareDeferredSnapshotResult =
  | { readonly kind: 'deferred'; readonly snapshot: StoredOpenAIResponsesSnapshot }
  | { readonly kind: 'fallback' }
  | { readonly kind: 'missing' };

export interface OpenAIResponsesStatefulStore {
  readonly apiKeyId: string;
  readonly polyHashKey: PolyHashKey;
  readonly writesState: boolean;
  prepareDeferredSnapshot(id: string): Promise<PrepareDeferredSnapshotResult>;
  expandDeferredSnapshot(): Promise<readonly StoredOpenAIResponsesItem[] | null>;
  loadSnapshot(id: string): Promise<StoredOpenAIResponsesSnapshot | null>;
  loadInputItems(
    sourceItems: readonly CanonicalOpenAIResponsesInputItem<TextValue>[],
    inputItemsToStage: readonly CanonicalOpenAIResponsesInputItem<TextValue>[],
  ): Promise<void>;
  getItemById(id: string): StoredOpenAIResponsesItem | undefined;
  stageInputItems(items: readonly CanonicalOpenAIResponsesInputItem<TextValue>[]): void;
  persistOutputItem(row: StoredOpenAIResponsesItem): Promise<void>;
  commitSnapshot(
    responseId: string,
    mode: OpenAIResponsesSnapshotMode,
    outputItemIds: readonly string[],
  ): Promise<{ readonly durable: boolean }>;
}

class LayeredOpenAIResponsesStatefulStore implements OpenAIResponsesStatefulStore {
  private readonly loadedItems = new Map<string, StoredOpenAIResponsesItem>();
  private readonly loadedByItemHash = new Map<string, StoredOpenAIResponsesItem>();
  private readonly stagedInputItemIds: string[] = [];
  private previousSnapshotItemIds: string[] = [];
  private deferredSnapshot: StoredOpenAIResponsesSnapshot | null = null;
  private readonly deferredWriteBackings = new Set<OpenAIResponsesStatefulBacking>();
  private deferredMinRefreshedAt = 0;
  private readonly committedItemIds = new Set<string>();
  private readonly inputItemHashes = new WeakMap<CanonicalOpenAIResponsesInputItem<TextValue>, string>();

  constructor(private readonly options: LayeredOpenAIResponsesStatefulStoreOptions) {}

  get apiKeyId(): string {
    return this.options.apiKeyId;
  }

  get polyHashKey(): PolyHashKey {
    return this.options.polyHashKey;
  }

  get writesState(): boolean {
    return this.options.writes.length > 0;
  }

  async prepareDeferredSnapshot(id: string): Promise<PrepareDeferredSnapshotResult> {
    const writesDurable = this.options.writes.some(write => write.durable);

    // HTTP `store: false`: verify snapshot and item visibility in read storage
    // without mutating `refreshed_at` or loading payloads/blobs.
    if (this.options.writes.length === 0) {
      for (const backing of this.options.reads) {
        const snapshot = await backing.lookupSnapshot(this.apiKeyId, id);
        if (snapshot === null) continue;
        const verified = await backing.verifyItemsExist(this.apiKeyId, snapshot.itemIds);
        if (verified === null) continue;
        const cloned = cloneStoredOpenAIResponsesSnapshot(snapshot);
        this.deferredSnapshot = cloned;
        this.previousSnapshotItemIds = [...cloned.itemIds];
        return { kind: 'deferred', snapshot: cloned };
      }
      return { kind: 'missing' };
    }

    const refreshedAt = quantizeOpenAIResponsesRefreshedAt(Date.now());

    // Same-day turns only verify item visibility (read-only); cross-day turns
    // bump `refreshed_at` at ingress so scheduled sweeps cannot collect items
    // while the stream is open.
    const verifyOrPin = async (
      backing: OpenAIResponsesStatefulBacking,
      snapshot: StoredOpenAIResponsesSnapshot,
    ): Promise<{ readonly minRefreshedAt: number } | null> => {
      if (snapshot.refreshedAt >= refreshedAt) {
        return await backing.verifyItemsExist(this.apiKeyId, snapshot.itemIds);
      }
      const refreshed = await backing.refreshItemsByIds(this.apiKeyId, snapshot.itemIds, refreshedAt);
      if (refreshed !== null) {
        await backing.insertSnapshot({ ...snapshot, refreshedAt });
      }
      return refreshed;
    };

    // Ephemeral-only writes (WebSocket `store: false`): defer only when the
    // non-durable backing already holds the snapshot and its items; otherwise
    // fall back to `loadSnapshot` so durable history hydrates into local memory.
    if (!writesDurable) {
      const local = this.options.writes[0]!;
      const snapshot = await local.lookupSnapshot(this.apiKeyId, id);
      if (snapshot === null) return { kind: 'fallback' };
      const checked = await verifyOrPin(local, snapshot);
      if (checked === null) return { kind: 'fallback' };
      const cloned = cloneStoredOpenAIResponsesSnapshot({
        ...snapshot,
        refreshedAt: Math.max(snapshot.refreshedAt, refreshedAt),
      });
      this.deferredSnapshot = cloned;
      this.previousSnapshotItemIds = [...cloned.itemIds];
      this.deferredWriteBackings.clear();
      this.deferredWriteBackings.add(local);
      this.deferredMinRefreshedAt = checked.minRefreshedAt;
      return { kind: 'deferred', snapshot: cloned };
    }

    // Durable writes (HTTP `store: true` or WebSocket `store: true`): require
    // the durable backing to hold all historical items (and pin them across day
    // boundaries) so sweeps cannot collect them mid-stream. When only WS local
    // memory holds the snapshot past durable retention, fall back to
    // `loadSnapshot` to re-commit from local memory into durable storage.
    const durableRead = this.options.reads.find(backing => backing.durable);
    const durableWrite = this.options.writes.find(backing => backing.durable);
    if (durableRead === undefined || durableWrite === undefined) {
      return { kind: 'missing' };
    }
    const hasEphemeralSnapshot = async (): Promise<boolean> => {
      for (const backing of this.options.reads) {
        if (backing.durable) continue;
        if (await backing.lookupSnapshot(this.apiKeyId, id) !== null) return true;
      }
      return false;
    };

    const snapshot = await durableRead.lookupSnapshot(this.apiKeyId, id);
    if (snapshot === null) {
      return (await hasEphemeralSnapshot()) ? { kind: 'fallback' } : { kind: 'missing' };
    }
    const durableChecked = await verifyOrPin(durableWrite, snapshot);
    if (durableChecked === null) {
      return (await hasEphemeralSnapshot()) ? { kind: 'fallback' } : { kind: 'missing' };
    }

    let minRefreshedAt = durableChecked.minRefreshedAt;
    this.deferredWriteBackings.clear();
    this.deferredWriteBackings.add(durableWrite);
    for (const write of this.options.writes) {
      if (write.durable) continue;
      const localChecked = await verifyOrPin(write, snapshot);
      if (localChecked === null) continue;
      this.deferredWriteBackings.add(write);
      if (localChecked.minRefreshedAt < minRefreshedAt) {
        minRefreshedAt = localChecked.minRefreshedAt;
      }
    }

    const cloned = cloneStoredOpenAIResponsesSnapshot({
      ...snapshot,
      refreshedAt: Math.max(snapshot.refreshedAt, refreshedAt),
    });
    this.deferredSnapshot = cloned;
    this.previousSnapshotItemIds = [...cloned.itemIds];
    this.deferredMinRefreshedAt = minRefreshedAt;
    return { kind: 'deferred', snapshot: cloned };
  }

  async expandDeferredSnapshot(): Promise<readonly StoredOpenAIResponsesItem[] | null> {
    const snapshot = this.deferredSnapshot;
    if (snapshot === null) {
      throw new Error('Cannot expand deferred OpenAI Responses snapshot when none was deferred');
    }
    await this.loadItems({ ids: snapshot.itemIds, itemHashes: [] });
    if (!snapshot.itemIds.every(itemId => this.loadedItems.has(itemId))) {
      return null;
    }
    const items = snapshot.itemIds.map(itemId => this.loadedItems.get(itemId)!);
    await this.refreshLoadedSnapshot(snapshot, items);
    this.deferredSnapshot = null;
    this.deferredWriteBackings.clear();
    this.deferredMinRefreshedAt = 0;
    return items.map(cloneStoredOpenAIResponsesItem);
  }

  async loadSnapshot(id: string): Promise<StoredOpenAIResponsesSnapshot | null> {
    for (const backing of this.options.reads) {
      const snapshot = await backing.lookupSnapshot(this.apiKeyId, id);
      if (snapshot === null) continue;
      await this.loadItems({ ids: snapshot.itemIds, itemHashes: [] });
      if (!snapshot.itemIds.every(itemId => this.loadedItems.has(itemId))) continue;
      const items = snapshot.itemIds.map(itemId => this.loadedItems.get(itemId)!);
      await this.refreshLoadedSnapshot(snapshot, items);
      this.previousSnapshotItemIds = [...snapshot.itemIds];
      return cloneStoredOpenAIResponsesSnapshot(snapshot);
    }
    return null;
  }

  async loadInputItems(
    sourceItems: readonly CanonicalOpenAIResponsesInputItem<TextValue>[],
    inputItemsToStage: readonly CanonicalOpenAIResponsesInputItem<TextValue>[],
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
      itemHashes.add(this.hashInputItem(item));
    }
    await this.loadItems({ ids: [...ids], itemHashes: [...itemHashes] });
  }

  getItemById(id: string): StoredOpenAIResponsesItem | undefined {
    const row = this.loadedItems.get(id);
    return row === undefined ? undefined : cloneStoredOpenAIResponsesItem(row);
  }

  stageInputItems(items: readonly CanonicalOpenAIResponsesInputItem<TextValue>[]): void {
    if (!this.writesState) return;
    for (const item of items) this.stageInputItem(item);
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

  async commitSnapshot(
    responseId: string,
    mode: OpenAIResponsesSnapshotMode,
    outputItemIds: readonly string[],
  ): Promise<{ readonly durable: boolean }> {
    if (this.options.writes.length === 0) return { durable: false };
    const itemIds = mode === 'replace'
      ? [...outputItemIds]
      : [...this.previousSnapshotItemIds, ...this.stagedInputItemIds, ...outputItemIds];
    if (itemIds.length === 0) return { durable: false };

    const uniqueItemIds = [...new Set(itemIds)];
    const deferredItemIdSet = new Set(
      mode === 'replace' || this.deferredSnapshot === null ? [] : this.previousSnapshotItemIds,
    );
    const deferredIdsToRefresh: string[] = [];
    const loadedRows: StoredOpenAIResponsesItem[] = [];
    for (const id of uniqueItemIds) {
      const row = this.loadedItems.get(id);
      if (row !== undefined) {
        loadedRows.push(row);
      } else if (deferredItemIdSet.has(id)) {
        deferredIdsToRefresh.push(id);
      } else {
        throw new Error(`OpenAI Responses snapshot item disappeared before commit: ${id}`);
      }
    }

    await this.commitItems(loadedRows);
    const refreshedAt = quantizeOpenAIResponsesRefreshedAt(Date.now());
    const staleRows = loadedRows.filter(row => row.refreshedAt < refreshedAt);
    if (staleRows.length > 0) {
      await Promise.all(this.options.writes.map(write => write.refreshItems(staleRows, refreshedAt, this.polyHashKey)));
      for (const row of staleRows) {
        if (row.refreshedAt < refreshedAt) row.refreshedAt = refreshedAt;
      }
    }

    let snapshotRefreshedAt = loadedRows.length > 0
      ? Math.min(...loadedRows.map(row => row.refreshedAt))
      : refreshedAt;

    const deferredSnapshot = this.deferredSnapshot;
    const needsDeferredRefresh = this.deferredMinRefreshedAt < refreshedAt;
    const eligibleWrites: OpenAIResponsesStatefulBacking[] = [];
    for (const write of this.options.writes) {
      if (deferredIdsToRefresh.length > 0) {
        if (!this.deferredWriteBackings.has(write)) {
          // A WebSocket `store: true` turn continuing a durable-only snapshot
          // verified/pinned historical items in durable storage while its
          // ephemeral local layer does not hold them; skip writing an
          // incomplete copy to local memory so durable storage owns the chain.
          continue;
        }
        if (needsDeferredRefresh) {
          const refreshed = await write.refreshItemsByIds(this.apiKeyId, deferredIdsToRefresh, refreshedAt);
          if (refreshed === null) continue;
          if (refreshed.minRefreshedAt < snapshotRefreshedAt) {
            snapshotRefreshedAt = refreshed.minRefreshedAt;
          }
        } else if (this.deferredMinRefreshedAt < snapshotRefreshedAt) {
          snapshotRefreshedAt = this.deferredMinRefreshedAt;
        }
      }
      if (mode !== 'replace' && deferredSnapshot !== null && deferredSnapshot.refreshedAt < refreshedAt) {
        await write.insertSnapshot({ ...deferredSnapshot, refreshedAt });
      }
      eligibleWrites.push(write);
    }
    if (needsDeferredRefresh && eligibleWrites.length > 0) {
      this.deferredMinRefreshedAt = refreshedAt;
    }

    if (eligibleWrites.length === 0) {
      return { durable: false };
    }

    const snapshot: StoredOpenAIResponsesSnapshot = {
      id: responseId,
      apiKeyId: this.apiKeyId,
      itemIds,
      refreshedAt: snapshotRefreshedAt,
    };
    await Promise.all(eligibleWrites.map(write => write.insertSnapshot(snapshot)));
    return { durable: eligibleWrites.some(write => write.durable) };
  }

  private async refreshLoadedSnapshot(
    snapshot: StoredOpenAIResponsesSnapshot,
    items: readonly StoredOpenAIResponsesItem[],
  ): Promise<void> {
    if (this.options.writes.length === 0) return;
    const refreshedAt = quantizeOpenAIResponsesRefreshedAt(Date.now());
    const staleItems = items.filter(item => item.refreshedAt < refreshedAt);
    const refreshedItems = items.map(item =>
      (item.refreshedAt < refreshedAt ? { ...item, refreshedAt } : item));
    await this.commitItems(refreshedItems);
    await Promise.all(this.options.writes.map(async write => {
      if (staleItems.length > 0) await write.refreshItems(staleItems, refreshedAt, this.polyHashKey);
      await write.insertSnapshot({ ...snapshot, refreshedAt });
    }));
    for (const item of items) {
      if (item.refreshedAt < refreshedAt) item.refreshedAt = refreshedAt;
    }
    if (snapshot.refreshedAt < refreshedAt) snapshot.refreshedAt = refreshedAt;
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

  private stageInputItem(item: CanonicalOpenAIResponsesInputItem<TextValue>): void {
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
        itemHash: this.hashInputItem(item),
        refreshedAt: quantizeOpenAIResponsesRefreshedAt(Date.now()),
      };
      this.stagedInputItemIds.push(id);
      this.rememberItem(created);
      return;
    }

    const itemHash = this.hashInputItem(item);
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

  private hashInputItem(item: CanonicalOpenAIResponsesInputItem<TextValue>): string {
    const cached = this.inputItemHashes.get(item);
    if (cached !== undefined) return cached;
    const hash = hashOpenAIResponsesItem(item, this.polyHashKey);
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
      assertSameStoredOpenAIResponsesItem(row, committed, this.polyHashKey);
      return [];
    });
    if (pending.length === 0) return;
    for (const write of this.options.writes) await write.insertItems(pending, this.polyHashKey);
    for (const row of pending) this.committedItemIds.add(row.id);
  }
}

class RepoOpenAIResponsesStatefulBacking implements OpenAIResponsesStatefulBacking {
  readonly durable = true;
  private readonly earliestVisibleCutoff: number;

  constructor(
    private readonly repo: Repo,
    requestStartedAt: number,
    retentionSeconds: number,
  ) {
    this.earliestVisibleCutoff = openaiResponsesStateCutoff(requestStartedAt, retentionSeconds);
  }

  async lookupItems(query: OpenAIResponsesStatefulItemLookup): Promise<StoredOpenAIResponsesItem[]> {
    const [byId, byItemHash] = await Promise.all([
      query.ids.length > 0
        ? this.repo.openaiResponsesItems.lookupMany(query.apiKeyId, query.ids, this.earliestVisibleCutoff)
        : Promise.resolve([]),
      query.itemHashes.length > 0
        ? this.repo.openaiResponsesItems.lookupManyByItemHash(query.apiKeyId, query.itemHashes, this.earliestVisibleCutoff)
        : Promise.resolve([]),
    ]);
    const rows = new Map<string, StoredOpenAIResponsesItem>();
    for (const row of [...byId, ...byItemHash]) rows.set(scopedOpenAIResponsesKey(row.apiKeyId, row.id), row);
    return [...rows.values()];
  }

  async insertItems(items: readonly StoredOpenAIResponsesItem[], polyHashKey: PolyHashKey): Promise<void> {
    await this.repo.openaiResponsesItems.insertMany(items, this.earliestVisibleCutoff, polyHashKey);
  }

  async refreshItems(items: readonly StoredOpenAIResponsesItem[], refreshedAt: number, polyHashKey: PolyHashKey): Promise<void> {
    await this.repo.openaiResponsesItems.refreshMany(items, refreshedAt, this.earliestVisibleCutoff, polyHashKey);
  }

  async verifyItemsExist(
    apiKeyId: string,
    ids: readonly string[],
  ): Promise<{ readonly minRefreshedAt: number } | null> {
    return await this.repo.openaiResponsesItems.verifyItemsExist(apiKeyId, ids, this.earliestVisibleCutoff);
  }

  async refreshItemsByIds(
    apiKeyId: string,
    ids: readonly string[],
    refreshedAt: number,
  ): Promise<{ readonly minRefreshedAt: number } | null> {
    return await this.repo.openaiResponsesItems.refreshManyByIds(apiKeyId, ids, refreshedAt, this.earliestVisibleCutoff);
  }

  async lookupSnapshot(apiKeyId: string, id: string): Promise<StoredOpenAIResponsesSnapshot | null> {
    return await this.repo.openaiResponsesSnapshots.lookup(apiKeyId, id, this.earliestVisibleCutoff);
  }

  async insertSnapshot(snapshot: StoredOpenAIResponsesSnapshot): Promise<void> {
    await this.repo.openaiResponsesSnapshots.insert(snapshot);
  }
}

class MemoryOpenAIResponsesStatefulBacking implements OpenAIResponsesStatefulBacking {
  readonly durable = false;
  private readonly items = new Map<string, StoredOpenAIResponsesItem>();
  private readonly snapshots = new Map<string, StoredOpenAIResponsesSnapshot>();

  lookupItems(query: OpenAIResponsesStatefulItemLookup): Promise<StoredOpenAIResponsesItem[]> {
    const ids = new Set(query.ids);
    const hashes = new Set(query.itemHashes);
    return Promise.resolve([...this.items.values()]
      .filter(row => row.apiKeyId === query.apiKeyId && (ids.has(row.id) || hashes.has(row.itemHash)))
      .map(cloneStoredOpenAIResponsesItem)
      .toSorted(compareOpenAIResponsesItemsByFreshness));
  }

  async insertItems(items: readonly StoredOpenAIResponsesItem[], polyHashKey: PolyHashKey): Promise<void> {
    const quantizedItems = items.map(item => ({
      ...item,
      refreshedAt: quantizeOpenAIResponsesRefreshedAt(item.refreshedAt),
    }));
    const pending = new Map<string, StoredOpenAIResponsesItem>();
    for (const item of quantizedItems) {
      const key = scopedOpenAIResponsesKey(item.apiKeyId, item.id);
      const existing = pending.get(key) ?? this.items.get(key);
      if (existing !== undefined) assertSameStoredOpenAIResponsesItem(item, existing, polyHashKey);
      else pending.set(key, item);
    }
    for (const [key, item] of pending) this.items.set(key, cloneStoredOpenAIResponsesItem(item));
    for (const item of quantizedItems) {
      const stored = this.items.get(scopedOpenAIResponsesKey(item.apiKeyId, item.id))!;
      if (stored.refreshedAt < item.refreshedAt) stored.refreshedAt = item.refreshedAt;
    }
  }

  async refreshItems(items: readonly StoredOpenAIResponsesItem[], refreshedAt: number, polyHashKey: PolyHashKey): Promise<void> {
    const quantizedRefreshedAt = quantizeOpenAIResponsesRefreshedAt(refreshedAt);
    const existing = items.map(item => this.items.get(scopedOpenAIResponsesKey(item.apiKeyId, item.id)));
    const missingIndex = existing.findIndex(item => item === undefined);
    if (missingIndex !== -1) {
      throw new Error(`OpenAI Responses item disappeared before retention refresh: ${items[missingIndex]!.id}`);
    }
    for (let index = 0; index < existing.length; index += 1) {
      assertSameStoredOpenAIResponsesItem(items[index]!, existing[index]!, polyHashKey);
      if (existing[index]!.refreshedAt < quantizedRefreshedAt) existing[index]!.refreshedAt = quantizedRefreshedAt;
    }
  }

  verifyItemsExist(
    apiKeyId: string,
    ids: readonly string[],
  ): Promise<{ readonly minRefreshedAt: number } | null> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return Promise.resolve({ minRefreshedAt: 0 });
    const existing = unique.map(id => this.items.get(scopedOpenAIResponsesKey(apiKeyId, id)));
    if (existing.some(item => item === undefined)) {
      return Promise.resolve(null);
    }
    const present = existing as StoredOpenAIResponsesItem[];
    return Promise.resolve({ minRefreshedAt: Math.min(...present.map(item => item.refreshedAt)) });
  }

  refreshItemsByIds(
    apiKeyId: string,
    ids: readonly string[],
    refreshedAt: number,
  ): Promise<{ readonly minRefreshedAt: number } | null> {
    const unique = [...new Set(ids)];
    const quantizedRefreshedAt = quantizeOpenAIResponsesRefreshedAt(refreshedAt);
    if (unique.length === 0) return Promise.resolve({ minRefreshedAt: quantizedRefreshedAt });
    const existing = unique.map(id => this.items.get(scopedOpenAIResponsesKey(apiKeyId, id)));
    if (existing.some(item => item === undefined)) {
      return Promise.resolve(null);
    }
    const present = existing as StoredOpenAIResponsesItem[];
    for (const item of present) {
      if (item.refreshedAt < quantizedRefreshedAt) item.refreshedAt = quantizedRefreshedAt;
    }
    return Promise.resolve({ minRefreshedAt: Math.min(...present.map(item => item.refreshedAt)) });
  }

  lookupSnapshot(apiKeyId: string, id: string): Promise<StoredOpenAIResponsesSnapshot | null> {
    const snapshot = this.snapshots.get(scopedOpenAIResponsesKey(apiKeyId, id));
    return Promise.resolve(snapshot === undefined ? null : cloneStoredOpenAIResponsesSnapshot(snapshot));
  }

  insertSnapshot(snapshot: StoredOpenAIResponsesSnapshot): Promise<void> {
    const quantized = {
      ...snapshot,
      refreshedAt: quantizeOpenAIResponsesRefreshedAt(snapshot.refreshedAt),
    };
    const key = scopedOpenAIResponsesKey(quantized.apiKeyId, quantized.id);
    const existing = this.snapshots.get(key);
    if (existing === undefined || quantized.refreshedAt > existing.refreshedAt) {
      this.snapshots.set(key, cloneStoredOpenAIResponsesSnapshot(quantized));
    }
    return Promise.resolve();
  }

  // https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/src/specifications/2026-04-24.mdx#L127
  evictSnapshot(apiKeyId: string, id: string): void {
    this.snapshots.delete(scopedOpenAIResponsesKey(apiKeyId, id));
  }
}

interface OpenAIResponsesStatePolicy {
  readonly apiKeyId: string;
  readonly retentionSeconds: number;
  readonly polyHashKey: PolyHashKey;
}

const createDurableBacking = (
  repo: Repo,
  policy: OpenAIResponsesStatePolicy,
  requestStartedAt: number,
): RepoOpenAIResponsesStatefulBacking | null =>
  policy.retentionSeconds === 0
    ? null
    : new RepoOpenAIResponsesStatefulBacking(repo, requestStartedAt, policy.retentionSeconds);

export const httpSessionWritesState = (
  retentionSeconds: number,
  store: boolean | null | undefined,
): boolean => retentionSeconds !== 0 && store !== false;

export const createOpenAIResponsesHttpStore = (
  repo: Repo,
  policy: OpenAIResponsesStatePolicy,
  requestStartedAt: number,
  store: boolean | undefined,
): OpenAIResponsesStatefulStore => {
  const durable = createDurableBacking(repo, policy, requestStartedAt);
  return new LayeredOpenAIResponsesStatefulStore({
    apiKeyId: policy.apiKeyId,
    polyHashKey: policy.polyHashKey,
    reads: durable === null ? [] : [durable],
    writes: durable !== null && httpSessionWritesState(policy.retentionSeconds, store) ? [durable] : [],
  });
};

export interface OpenAIResponsesWebSocketSession {
  createStore(
    repo: Repo,
    policy: OpenAIResponsesStatePolicy,
    requestStartedAt: number,
    store: boolean | undefined,
  ): OpenAIResponsesStatefulStore;
  evictSnapshot(apiKeyId: string, id: string): void;
}

export const createOpenAIResponsesWebSocketSession = (): OpenAIResponsesWebSocketSession => {
  // https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/src/specifications/2026-04-24.mdx#L125
  const local = new MemoryOpenAIResponsesStatefulBacking();
  return {
    createStore(repo, policy, requestStartedAt, store) {
      const durable = createDurableBacking(repo, policy, requestStartedAt);
      const writes = store === false || durable === null ? [local] : [local, durable];
      return new LayeredOpenAIResponsesStatefulStore({
        apiKeyId: policy.apiKeyId,
        polyHashKey: policy.polyHashKey,
        reads: durable === null ? [local] : [local, durable],
        writes,
      });
    },
    evictSnapshot(apiKeyId, id) {
      local.evictSnapshot(apiKeyId, id);
    },
  };
};

// OpenAI's verbatim previous_response_not_found envelope. Codex compares this
export const expandPreviousResponseId = async <
  TPayload extends Pick<CanonicalOpenAIResponsesPayload<TextValue>, 'input' | 'previous_response_id'>,
>(
  payload: TPayload,
  store: OpenAIResponsesStatefulStore,
): Promise<{ readonly ok: true; readonly payload: TPayload } | { readonly ok: false; readonly previousResponseId: string }> => {
  const previousResponseId = payload.previous_response_id;
  if (previousResponseId === undefined || previousResponseId === null) {
    return { ok: true, payload };
  }

  const snapshot = await store.loadSnapshot(previousResponseId);
  if (snapshot === null) {
    return { ok: false, previousResponseId };
  }

  const { previous_response_id: _previous, ...rest } = payload;
  return {
    ok: true,
    payload: {
      ...rest,
      input: [
        ...snapshot.itemIds.map(id => ({ type: 'item_reference' as const, id })),
        ...payload.input,
      ],
    } as TPayload,
  };
};

export const hydrateOpenAIResponsesPayload = <
  TPayload extends Pick<CanonicalOpenAIResponsesPayload<TextValue>, 'input'>,
>(
  payload: TPayload,
  store: OpenAIResponsesStatefulStore,
): { readonly ok: true; readonly payload: TPayload } | { readonly ok: false; readonly itemId: string } => {
  const hydrated: CanonicalOpenAIResponsesInputItem<TextValue>[] = [];
  let changed = false;
  for (const item of payload.input) {
    const id = openaiResponsesItemId(item);
    if (id === null) {
      hydrated.push(item);
      continue;
    }
    const stored = store.getItemById(id);
    if (stored === undefined) {
      if (item.type === 'item_reference') return { ok: false, itemId: id };
      hydrated.push(item);
      continue;
    }
    hydrated.push(stored.payload.item as CanonicalOpenAIResponsesInputItem<TextValue>);
    changed = true;
  }
  return {
    ok: true,
    payload: changed ? { ...payload, input: hydrated } : payload,
  };
};
