import { createOpenAIResponsesStorageKey, openaiResponsesItemId } from '../items.ts';
import {
  cloneStoredOpenAIResponsesItem,
  cloneStoredOpenAIResponsesSnapshot,
  compareOpenAIResponsesItemsByFreshness,
  scopedOpenAIResponsesKey,

  openaiResponsesStateCutoff,
  quantizeOpenAIResponsesRefreshedAt,
} from '@floway-dev/gateway-repo';
import type {
  OpenAIResponsesContentHasher,
  Repo,
  StoredOpenAIResponsesItem,
  StoredOpenAIResponsesSnapshot,
} from '@floway-dev/gateway-repo';
import type { TextValue } from '@floway-dev/json-shared';
import type {
  CanonicalOpenAIResponsesInputItem,
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesOutputItemEx,
} from '@floway-dev/protocols/openai-responses';

interface OpenAIResponsesStatefulItemLookup {
  readonly apiKeyId: string;
  readonly ids: readonly string[];
  readonly itemHashes: readonly string[];
}

interface OpenAIResponsesStatefulBacking {
  readonly durable: boolean;
  lookupItems(query: OpenAIResponsesStatefulItemLookup): Promise<StoredOpenAIResponsesItem[]>;
  insertItems(items: readonly StoredOpenAIResponsesItem[]): Promise<void>;
  refreshItems(items: readonly StoredOpenAIResponsesItem[], refreshedAt: number): Promise<void>;
  lookupSnapshot(apiKeyId: string, id: string): Promise<StoredOpenAIResponsesSnapshot | null>;
  insertSnapshot(snapshot: StoredOpenAIResponsesSnapshot): Promise<void>;
}

interface LayeredOpenAIResponsesStatefulStoreOptions {
  readonly apiKeyId: string;
  readonly contentHasher: OpenAIResponsesContentHasher;
  readonly reads: readonly OpenAIResponsesStatefulBacking[];
  readonly writes: readonly OpenAIResponsesStatefulBacking[];
}

type OpenAIResponsesSnapshotMode = 'append' | 'replace';

export interface OpenAIResponsesStatefulStore {
  readonly apiKeyId: string;
  readonly writesState: boolean;
  readonly writesDurableState: boolean;
  loadSnapshot(id: string): Promise<StoredOpenAIResponsesSnapshot | null>;
  loadInputItems(
    sourceItems: readonly CanonicalOpenAIResponsesInputItem<TextValue>[],
    inputItemsToStage: readonly CanonicalOpenAIResponsesInputItem<TextValue>[],
  ): Promise<void>;
  getItemById(id: string): StoredOpenAIResponsesItem | undefined;
  stageInputItems(items: readonly CanonicalOpenAIResponsesInputItem<TextValue>[]): void;
  persistOutputItem(item: OpenAIResponsesOutputItemEx): Promise<string>;
  commitSnapshot(
    responseId: string,
    mode: OpenAIResponsesSnapshotMode,
    outputItemIds: readonly string[],
  ): Promise<void>;
}

class LayeredOpenAIResponsesStatefulStore implements OpenAIResponsesStatefulStore {
  private readonly loadedItems = new Map<string, StoredOpenAIResponsesItem>();
  private readonly loadedByItemHash = new Map<string, StoredOpenAIResponsesItem>();
  private readonly stagedInputItemIds: string[] = [];
  private previousSnapshotItemIds: string[] = [];
  private readonly committedItemIds = new Set<string>();
  private readonly inputItemHashes = new WeakMap<CanonicalOpenAIResponsesInputItem<TextValue>, string>();

  constructor(private readonly options: LayeredOpenAIResponsesStatefulStoreOptions) {}

  get apiKeyId(): string {
    return this.options.apiKeyId;
  }

  get writesState(): boolean {
    return this.options.writes.length > 0;
  }

  get writesDurableState(): boolean {
    return this.options.writes.some(write => write.durable);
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
        await this.commitAndRefreshItems(items, refreshedAt);
        await Promise.all(this.options.writes.map(write => write.insertSnapshot({ ...snapshot, refreshedAt })));
        if (snapshot.refreshedAt < refreshedAt) snapshot.refreshedAt = refreshedAt;
      }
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

  async persistOutputItem(item: OpenAIResponsesOutputItemEx): Promise<string> {
    const id = openaiResponsesItemId(item);
    if (id === null) throw new TypeError(`OpenAI Responses ${item.type} output has no id`);
    if (!this.writesState) return id;
    const cloned = cloneStoredOpenAIResponsesItem({
      id,
      apiKeyId: this.apiKeyId,
      payload: { item },
      itemHash: this.options.contentHasher.hashValue(item),
      refreshedAt: quantizeOpenAIResponsesRefreshedAt(Date.now()),
    });
    await this.commitItems([cloned]);
    this.rememberItem(cloned);
    return id;
  }

  async commitSnapshot(
    responseId: string,
    mode: OpenAIResponsesSnapshotMode,
    outputItemIds: readonly string[],
  ): Promise<void> {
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
    const refreshedAt = quantizeOpenAIResponsesRefreshedAt(Date.now());
    await this.commitAndRefreshItems(uniqueRows, refreshedAt);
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
    const hash = this.options.contentHasher.hashValue(item);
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

  private async commitAndRefreshItems(rows: readonly StoredOpenAIResponsesItem[], refreshedAt: number): Promise<void> {
    if (rows.length === 0) return;
    const staleAlreadyCommitted = rows.filter(row =>
      this.committedItemIds.has(row.id) && row.refreshedAt < refreshedAt);
    const refreshedRows = rows.map(row => (row.refreshedAt < refreshedAt ? { ...row, refreshedAt } : row));
    await this.commitItems(refreshedRows);
    if (staleAlreadyCommitted.length > 0) {
      await Promise.all(this.options.writes.map(write =>
        write.refreshItems(staleAlreadyCommitted, refreshedAt)));
    }
    for (const row of rows) {
      if (row.refreshedAt < refreshedAt) row.refreshedAt = refreshedAt;
    }
  }

  private async commitItems(rows: readonly StoredOpenAIResponsesItem[]): Promise<void> {
    const pending = rows.flatMap(row => {
      if (!this.committedItemIds.has(row.id)) return [row];
      const committed = this.loadedItems.get(row.id);
      if (committed === undefined) throw new Error(`Committed OpenAI Responses item disappeared from request state: ${row.id}`);
      // A snapshot can pass the loaded row itself. Only a distinct row can conflict with it.
      if (row !== committed) this.options.contentHasher.assertSameItem(row, committed);
      return [];
    });
    if (pending.length === 0) return;
    for (const write of this.options.writes) await write.insertItems(pending);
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

class MemoryOpenAIResponsesStatefulBacking {
  private readonly items = new Map<string, StoredOpenAIResponsesItem>();
  private readonly snapshots = new Map<string, StoredOpenAIResponsesSnapshot>();

  scoped(contentHasher: OpenAIResponsesContentHasher): OpenAIResponsesStatefulBacking {
    return {
      durable: false,
      lookupItems: query => this.lookupItems(query),
      insertItems: items => this.insertItems(items, contentHasher),
      refreshItems: (items, refreshedAt) => this.refreshItems(items, refreshedAt, contentHasher),
      lookupSnapshot: (apiKeyId, id) => this.lookupSnapshot(apiKeyId, id),
      insertSnapshot: snapshot => this.insertSnapshot(snapshot),
    };
  }

  lookupItems(query: OpenAIResponsesStatefulItemLookup): Promise<StoredOpenAIResponsesItem[]> {
    const ids = new Set(query.ids);
    const hashes = new Set(query.itemHashes);
    return Promise.resolve([...this.items.values()]
      .filter(row => row.apiKeyId === query.apiKeyId && (ids.has(row.id) || hashes.has(row.itemHash)))
      .map(cloneStoredOpenAIResponsesItem)
      .toSorted(compareOpenAIResponsesItemsByFreshness));
  }

  async insertItems(
    items: readonly StoredOpenAIResponsesItem[],
    contentHasher: OpenAIResponsesContentHasher,
  ): Promise<void> {
    const quantizedItems = items.map(item => ({
      ...item,
      refreshedAt: quantizeOpenAIResponsesRefreshedAt(item.refreshedAt),
    }));
    const pending = new Map<string, StoredOpenAIResponsesItem>();
    for (const item of quantizedItems) {
      const key = scopedOpenAIResponsesKey(item.apiKeyId, item.id);
      const existing = pending.get(key) ?? this.items.get(key);
      if (existing !== undefined) contentHasher.assertSameItem(item, existing);
      else pending.set(key, item);
    }
    for (const [key, item] of pending) this.items.set(key, cloneStoredOpenAIResponsesItem(item));
    for (const item of quantizedItems) {
      const stored = this.items.get(scopedOpenAIResponsesKey(item.apiKeyId, item.id))!;
      if (stored.refreshedAt < item.refreshedAt) stored.refreshedAt = item.refreshedAt;
    }
  }

  async refreshItems(
    items: readonly StoredOpenAIResponsesItem[],
    refreshedAt: number,
    contentHasher: OpenAIResponsesContentHasher,
  ): Promise<void> {
    const quantizedRefreshedAt = quantizeOpenAIResponsesRefreshedAt(refreshedAt);
    const existing = items.map(item => this.items.get(scopedOpenAIResponsesKey(item.apiKeyId, item.id)));
    const missingIndex = existing.findIndex(item => item === undefined);
    if (missingIndex !== -1) {
      throw new Error(`OpenAI Responses item disappeared before retention refresh: ${items[missingIndex]!.id}`);
    }
    for (let index = 0; index < existing.length; index += 1) {
      contentHasher.assertSameItem(items[index]!, existing[index]!);
      if (existing[index]!.refreshedAt < quantizedRefreshedAt) existing[index]!.refreshedAt = quantizedRefreshedAt;
    }
  }

  lookupSnapshot(apiKeyId: string, id: string): Promise<StoredOpenAIResponsesSnapshot | null> {
    const snapshot = this.snapshots.get(scopedOpenAIResponsesKey(apiKeyId, id));
    return Promise.resolve(snapshot === undefined ? null : cloneStoredOpenAIResponsesSnapshot(snapshot));
  }

  // A connection keeps only its most recent response addressable, and the
  // items that response references. A newer snapshot therefore replaces every
  // older one of the same API key, which releases items that only older
  // snapshots (or an abandoned turn) referenced, such as everything before a
  // compaction.
  // https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/src/specifications/2026-04-24.mdx#L125-L127
  insertSnapshot(snapshot: StoredOpenAIResponsesSnapshot): Promise<void> {
    const quantized = {
      ...snapshot,
      refreshedAt: quantizeOpenAIResponsesRefreshedAt(snapshot.refreshedAt),
    };
    const key = scopedOpenAIResponsesKey(quantized.apiKeyId, quantized.id);
    const existing = this.snapshots.get(key);
    if (existing !== undefined && quantized.refreshedAt <= existing.refreshedAt) return Promise.resolve();
    for (const [otherKey, other] of this.snapshots) {
      if (other.apiKeyId === quantized.apiKeyId) this.snapshots.delete(otherKey);
    }
    this.snapshots.set(key, cloneStoredOpenAIResponsesSnapshot(quantized));
    this.pruneUnreferencedItems();
    return Promise.resolve();
  }

  // https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/src/specifications/2026-04-24.mdx#L127
  evictSnapshot(apiKeyId: string, id: string): void {
    this.snapshots.delete(scopedOpenAIResponsesKey(apiKeyId, id));
    this.pruneUnreferencedItems();
  }

  private pruneUnreferencedItems(): void {
    const referenced = new Set<string>();
    for (const snapshot of this.snapshots.values()) {
      for (const itemId of snapshot.itemIds) referenced.add(scopedOpenAIResponsesKey(snapshot.apiKeyId, itemId));
    }
    for (const key of this.items.keys()) {
      if (!referenced.has(key)) this.items.delete(key);
    }
  }
}

interface OpenAIResponsesStatePolicy {
  readonly apiKeyId: string;
  readonly retentionSeconds: number;
  readonly contentHasher: OpenAIResponsesContentHasher;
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
    contentHasher: policy.contentHasher,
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
      const scopedLocal = local.scoped(policy.contentHasher);
      const durable = createDurableBacking(repo, policy, requestStartedAt);
      const writes = store === false || durable === null ? [scopedLocal] : [scopedLocal, durable];
      return new LayeredOpenAIResponsesStatefulStore({
        apiKeyId: policy.apiKeyId,
        contentHasher: policy.contentHasher,
        reads: durable === null ? [scopedLocal] : [scopedLocal, durable],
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
