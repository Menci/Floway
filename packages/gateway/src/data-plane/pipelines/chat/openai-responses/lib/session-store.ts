import { createOpenAIResponsesStorageKey, hashOpenAIResponsesItem, openaiResponsesItemId } from './items.ts';
import {
  assertSameStoredOpenAIResponsesItem,
  cloneStoredOpenAIResponsesItem,
  cloneStoredOpenAIResponsesSnapshot,
  compareOpenAIResponsesItemsByFreshness,
  scopedOpenAIResponsesKey,
} from '../../../../../repo/openai-responses-clone.ts';
import {
  openaiResponsesStateCutoff,
  quantizeOpenAIResponsesRefreshedAt,
} from '../../../../../repo/openai-responses-retention.ts';
import type {
  ApiKey,
  Repo,
  StoredOpenAIResponsesItem,
  StoredOpenAIResponsesSnapshot,
} from '../../../../../repo/types.ts';
import type {
  CanonicalOpenAIResponsesInputItem,
  CanonicalOpenAIResponsesPayload,
} from '@floway-dev/protocols/openai-responses';
import { jsonProtocolError, type ProtocolError } from '@floway-dev/upstream';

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

export type OpenAIResponsesSnapshotMode = 'append' | 'replace';

export interface OpenAIResponsesStatefulStore {
  readonly apiKeyId: string;
  readonly writesState: boolean;
  loadSnapshot(id: string): Promise<StoredOpenAIResponsesSnapshot | null>;
  loadInputItems(
    sourceItems: readonly CanonicalOpenAIResponsesInputItem[],
    inputItemsToStage: readonly CanonicalOpenAIResponsesInputItem[],
  ): Promise<void>;
  getItemById(id: string): StoredOpenAIResponsesItem | undefined;
  stageInputItems(items: readonly CanonicalOpenAIResponsesInputItem[]): Promise<void>;
  persistOutputItem(row: StoredOpenAIResponsesItem): Promise<void>;
  commitSnapshot(
    responseId: string,
    mode: OpenAIResponsesSnapshotMode,
    outputItemIds: readonly string[],
  ): Promise<void>;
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

export class MemoryOpenAIResponsesStatefulBacking implements OpenAIResponsesStatefulBacking {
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

  async insertItems(items: readonly StoredOpenAIResponsesItem[]): Promise<void> {
    const quantizedItems = items.map(item => ({
      ...item,
      refreshedAt: quantizeOpenAIResponsesRefreshedAt(item.refreshedAt),
    }));
    const pending = new Map<string, StoredOpenAIResponsesItem>();
    for (const item of quantizedItems) {
      const key = scopedOpenAIResponsesKey(item.apiKeyId, item.id);
      const existing = pending.get(key) ?? this.items.get(key);
      if (existing !== undefined) assertSameStoredOpenAIResponsesItem(item, existing);
      else pending.set(key, item);
    }
    for (const [key, item] of pending) this.items.set(key, cloneStoredOpenAIResponsesItem(item));
    for (const item of quantizedItems) {
      const stored = this.items.get(scopedOpenAIResponsesKey(item.apiKeyId, item.id))!;
      if (stored.refreshedAt < item.refreshedAt) stored.refreshedAt = item.refreshedAt;
    }
  }

  async refreshItems(items: readonly StoredOpenAIResponsesItem[], refreshedAt: number): Promise<void> {
    const quantizedRefreshedAt = quantizeOpenAIResponsesRefreshedAt(refreshedAt);
    const existing = items.map(item => this.items.get(scopedOpenAIResponsesKey(item.apiKeyId, item.id)));
    const missingIndex = existing.findIndex(item => item === undefined);
    if (missingIndex !== -1) {
      throw new Error(`OpenAI Responses item disappeared before retention refresh: ${items[missingIndex]!.id}`);
    }
    for (let index = 0; index < existing.length; index += 1) {
      assertSameStoredOpenAIResponsesItem(items[index]!, existing[index]!);
      if (existing[index]!.refreshedAt < quantizedRefreshedAt) existing[index]!.refreshedAt = quantizedRefreshedAt;
    }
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

export type OpenAIResponsesStatePolicy = Pick<ApiKey, 'id' | 'openaiResponsesRetentionSeconds'>;

const createDurableBacking = (
  repo: Repo,
  apiKey: OpenAIResponsesStatePolicy,
  requestStartedAt: number,
): RepoOpenAIResponsesStatefulBacking | null =>
  apiKey.openaiResponsesRetentionSeconds === 0
    ? null
    : new RepoOpenAIResponsesStatefulBacking(repo, requestStartedAt, apiKey.openaiResponsesRetentionSeconds);

export const createOpenAIResponsesHttpStore = (
  repo: Repo,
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

export interface OpenAIResponsesWsSession {
  createStore(
    repo: Repo,
    apiKey: OpenAIResponsesStatePolicy,
    requestStartedAt: number,
    store: boolean | undefined,
  ): OpenAIResponsesStatefulStore;
  evictSnapshot(apiKeyId: string, id: string): void;
  registerTurnCommit(responseId: string, commit: () => Promise<void>): void;
  clearTurnCommit(responseId: string): void;
  commitInterruptedTurn(responseId: string): Promise<void>;
}

export const createOpenAIResponsesWsSession = (): OpenAIResponsesWsSession => {
  // https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/src/specifications/2026-04-24.mdx#L125
  const local = new MemoryOpenAIResponsesStatefulBacking();
  const activeCommits = new Map<string, () => Promise<void>>();
  return {
    createStore(repo, apiKey, requestStartedAt, store) {
      const durable = createDurableBacking(repo, apiKey, requestStartedAt);
      const writes = store === false || durable === null ? [local] : [local, durable];
      return new LayeredOpenAIResponsesStatefulStore({
        apiKeyId: apiKey.id,
        reads: durable === null ? [local] : [local, durable],
        writes,
      });
    },
    evictSnapshot(apiKeyId, id) {
      local.evictSnapshot(apiKeyId, id);
    },
    registerTurnCommit(responseId, commit) {
      activeCommits.set(responseId, commit);
    },
    clearTurnCommit(responseId) {
      activeCommits.delete(responseId);
    },
    async commitInterruptedTurn(responseId) {
      const commit = activeCommits.get(responseId);
      activeCommits.delete(responseId);
      if (commit !== undefined) await commit();
    },
  };
};

// Connection-scoped registry keyed by scalar `ws.sessionId` so mutable
// WebSocket connection caches never enter immutable fact dictionaries.
const wsSessions = new Map<string, OpenAIResponsesWsSession>();

export const registerOpenAIResponsesWsSession = (session: OpenAIResponsesWsSession): string => {
  const sessionId = crypto.randomUUID();
  wsSessions.set(sessionId, session);
  return sessionId;
};

export const getOpenAIResponsesWsSession = (sessionId: string): OpenAIResponsesWsSession | undefined =>
  wsSessions.get(sessionId);

export const unregisterOpenAIResponsesWsSession = (sessionId: string): void => {
  wsSessions.delete(sessionId);
};

// OpenAI's verbatim previous_response_not_found envelope. Codex compares this
// body byte-for-byte against upstream.
// - https://github.com/cline/cline/issues/9399
// - https://github.com/microsoft/semantic-kernel/issues/13128
// - https://github.com/router-for-me/CLIProxyAPI/issues/999
// - https://github.com/openai/openai-agents-python/issues/2020
export class PreviousResponseNotFoundError extends Error {
  readonly previousResponseId: string;

  constructor(previousResponseId: string) {
    super(`Previous response with id '${previousResponseId}' not found.`);
    this.name = 'PreviousResponseNotFoundError';
    this.previousResponseId = previousResponseId;
  }
}

export const previousResponseNotFoundProtocolError = (previousResponseId: string): ProtocolError =>
  jsonProtocolError(
    400,
    {
      error: {
        message: `Previous response with id '${previousResponseId}' not found.`,
        type: 'invalid_request_error',
        param: 'previous_response_id',
        code: 'previous_response_not_found',
      },
    },
    'local',
  );

export const itemNotFoundProtocolError = (itemId: string): ProtocolError =>
  jsonProtocolError(
    404,
    {
      error: {
        message: `Item with id '${itemId}' not found.`,
        type: 'invalid_request_error',
        param: 'input',
        code: null,
      },
    },
    'local',
  );

export const expandPreviousResponseId = async <
  TPayload extends Pick<CanonicalOpenAIResponsesPayload, 'input' | 'previous_response_id'>,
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
  TPayload extends Pick<CanonicalOpenAIResponsesPayload, 'input'>,
>(
  payload: TPayload,
  store: OpenAIResponsesStatefulStore,
): { readonly ok: true; readonly payload: TPayload } | { readonly ok: false; readonly itemId: string } => {
  const hydrated: CanonicalOpenAIResponsesInputItem[] = [];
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
    hydrated.push(stored.payload.item as CanonicalOpenAIResponsesInputItem);
    changed = true;
  }
  return {
    ok: true,
    payload: changed ? { ...payload, input: hydrated } : payload,
  };
};
