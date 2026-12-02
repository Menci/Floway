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
import type { Repo, StoredOpenAIResponsesItem, StoredOpenAIResponsesSnapshot } from '../../../../../repo/types.ts';
import type { OpenAIResponsesStatePolicy, OpenAIResponsesWsSession } from '../../common/facts.ts';
import type { HttpStreamError } from '@floway-dev/http';
import type { Result } from '@floway-dev/pipeline';
import { isJsonObject, type ProtocolStreamError } from '@floway-dev/protocols/common';
import {
  isOpenAIResponsesCompactionItem,
  openaiResponsesResultToEvents,
  type CanonicalOpenAIResponsesInputItem,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesCompactionResultEx,
  type OpenAIResponsesOutputItemEx,
  type OpenAIResponsesResultEx,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import type { ProtocolError } from '@floway-dev/upstream';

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
  commitSnapshot(responseId: string, mode: OpenAIResponsesSnapshotMode, outputItemIds: readonly string[]): Promise<void>;
}

export class LayeredOpenAIResponsesStatefulStore implements OpenAIResponsesStatefulStore {
  readonly #loadedItems = new Map<string, StoredOpenAIResponsesItem>();
  readonly #loadedByItemHash = new Map<string, StoredOpenAIResponsesItem>();
  readonly #stagedInputItemIds: string[] = [];
  #previousSnapshotItemIds: string[] = [];
  readonly #committedItemIds = new Set<string>();
  readonly #inputItemHashes = new WeakMap<CanonicalOpenAIResponsesInputItem, string>();
  readonly #options: LayeredOpenAIResponsesStatefulStoreOptions;

  constructor(options: LayeredOpenAIResponsesStatefulStoreOptions) {
    this.#options = options;
  }

  get apiKeyId(): string {
    return this.#options.apiKeyId;
  }

  get writesState(): boolean {
    return this.#options.writes.length > 0;
  }

  async loadSnapshot(id: string): Promise<StoredOpenAIResponsesSnapshot | null> {
    for (const backing of this.#options.reads) {
      const snapshot = await backing.lookupSnapshot(this.apiKeyId, id);
      if (snapshot === null) continue;
      await this.#loadItems({ ids: snapshot.itemIds, itemHashes: [] });
      if (!snapshot.itemIds.every(itemId => this.#loadedItems.has(itemId))) continue;
      if (this.#options.writes.length > 0) {
        const refreshedAt = quantizeOpenAIResponsesRefreshedAt(Date.now());
        const items = snapshot.itemIds.map(itemId => this.#loadedItems.get(itemId)!);
        await this.#commitItems(items);
        const staleItems = items.filter(item => item.refreshedAt < refreshedAt);
        await Promise.all(this.#options.writes.map(async write => {
          if (staleItems.length > 0) await write.refreshItems(staleItems, refreshedAt);
          await write.insertSnapshot({ ...snapshot, refreshedAt });
        }));
        for (const item of items) {
          if (item.refreshedAt < refreshedAt) item.refreshedAt = refreshedAt;
        }
        if (snapshot.refreshedAt < refreshedAt) snapshot.refreshedAt = refreshedAt;
      }
      this.#previousSnapshotItemIds = [...snapshot.itemIds];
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
      itemHashes.add(await this.#hashInputItem(item));
    }
    await this.#loadItems({ ids: [...ids], itemHashes: [...itemHashes] });
  }

  getItemById(id: string): StoredOpenAIResponsesItem | undefined {
    const row = this.#loadedItems.get(id);
    return row === undefined ? undefined : cloneStoredOpenAIResponsesItem(row);
  }

  async stageInputItems(items: readonly CanonicalOpenAIResponsesInputItem[]): Promise<void> {
    if (!this.writesState) return;
    for (const item of items) await this.#stageInputItem(item);
  }

  async persistOutputItem(row: StoredOpenAIResponsesItem): Promise<void> {
    if (!this.writesState) return;
    const cloned = cloneStoredOpenAIResponsesItem({
      ...row,
      refreshedAt: quantizeOpenAIResponsesRefreshedAt(row.refreshedAt),
    });
    await this.#commitItems([cloned]);
    this.#rememberItem(cloned);
  }

  async commitSnapshot(
    responseId: string,
    mode: OpenAIResponsesSnapshotMode,
    outputItemIds: readonly string[],
  ): Promise<void> {
    if (this.#options.writes.length === 0) return;
    const itemIds = mode === 'replace'
      ? [...outputItemIds]
      : [...this.#previousSnapshotItemIds, ...this.#stagedInputItemIds, ...outputItemIds];
    if (itemIds.length === 0) return;
    const uniqueRows = [...new Set(itemIds)].map(id => {
      const row = this.#loadedItems.get(id);
      if (row === undefined) throw new Error(`OpenAI Responses snapshot item disappeared before commit: ${id}`);
      return row;
    });
    await this.#commitItems(uniqueRows);
    const refreshedAt = quantizeOpenAIResponsesRefreshedAt(Date.now());
    const staleRows = uniqueRows.filter(row => row.refreshedAt < refreshedAt);
    if (staleRows.length > 0) {
      await Promise.all(this.#options.writes.map(write => write.refreshItems(staleRows, refreshedAt)));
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
    await Promise.all(this.#options.writes.map(write => write.insertSnapshot(snapshot)));
  }

  async #loadItems(query: { readonly ids: readonly string[]; readonly itemHashes: readonly string[] }): Promise<void> {
    let ids = query.ids.filter(id => !this.#loadedItems.has(id));
    for (const backing of this.#options.reads) {
      if (ids.length === 0 && query.itemHashes.length === 0) return;
      const results = await backing.lookupItems({ apiKeyId: this.apiKeyId, ids, itemHashes: query.itemHashes });
      for (const item of results) this.#rememberItem(item);
      ids = ids.filter(id => !this.#loadedItems.has(id));
    }
  }

  async #stageInputItem(item: CanonicalOpenAIResponsesInputItem): Promise<void> {
    if (item.type === 'compaction_trigger') return;
    if (item.type === 'item_reference') {
      const row = this.#loadedItems.get(item.id);
      if (row === undefined) throw new Error(`Cannot stage unresolved OpenAI Responses item_reference id=${item.id}`);
      this.#stagedInputItemIds.push(row.id);
      return;
    }

    const id = openaiResponsesItemId(item);
    if (id !== null) {
      const row = this.#loadedItems.get(id);
      if (row !== undefined) {
        this.#stagedInputItemIds.push(row.id);
        return;
      }

      const created: StoredOpenAIResponsesItem = {
        id,
        apiKeyId: this.apiKeyId,
        payload: { item },
        itemHash: await this.#hashInputItem(item),
        refreshedAt: quantizeOpenAIResponsesRefreshedAt(Date.now()),
      };
      this.#stagedInputItemIds.push(id);
      this.#rememberItem(created);
      return;
    }

    const itemHash = await this.#hashInputItem(item);
    const existing = this.#loadedByItemHash.get(itemHash);
    if (existing !== undefined) {
      this.#stagedInputItemIds.push(existing.id);
      return;
    }

    const row: StoredOpenAIResponsesItem = {
      id: createOpenAIResponsesStorageKey(),
      apiKeyId: this.apiKeyId,
      payload: { item },
      itemHash,
      refreshedAt: quantizeOpenAIResponsesRefreshedAt(Date.now()),
    };
    this.#stagedInputItemIds.push(row.id);
    this.#rememberItem(row);
  }

  async #hashInputItem(item: CanonicalOpenAIResponsesInputItem): Promise<string> {
    const cached = this.#inputItemHashes.get(item);
    if (cached !== undefined) return cached;
    const hash = await hashOpenAIResponsesItem(item);
    this.#inputItemHashes.set(item, hash);
    return hash;
  }

  #rememberItem(row: StoredOpenAIResponsesItem): void {
    const cloned = cloneStoredOpenAIResponsesItem(row);
    const existing = this.#loadedItems.get(cloned.id);
    if (existing !== undefined && existing.refreshedAt >= cloned.refreshedAt) return;
    this.#loadedItems.set(cloned.id, cloned);
    const byHash = this.#loadedByItemHash.get(cloned.itemHash);
    if (byHash === undefined || compareOpenAIResponsesItemsByFreshness(cloned, byHash) < 0) {
      this.#loadedByItemHash.set(cloned.itemHash, cloned);
    }
  }

  async #commitItems(rows: readonly StoredOpenAIResponsesItem[]): Promise<void> {
    const pending = rows.flatMap(row => {
      if (!this.#committedItemIds.has(row.id)) return [row];
      const committed = this.#loadedItems.get(row.id);
      if (committed === undefined) throw new Error(`Committed OpenAI Responses item disappeared from request state: ${row.id}`);
      assertSameStoredOpenAIResponsesItem(row, committed);
      return [];
    });
    if (pending.length === 0) return;
    for (const write of this.#options.writes) await write.insertItems(pending);
    for (const row of pending) this.#committedItemIds.add(row.id);
  }
}

export class RepoOpenAIResponsesStatefulBacking implements OpenAIResponsesStatefulBacking {
  readonly #repo: Pick<Repo, 'openaiResponsesItems' | 'openaiResponsesSnapshots'>;
  readonly #earliestVisibleCutoff: number;

  constructor(
    repo: Pick<Repo, 'openaiResponsesItems' | 'openaiResponsesSnapshots'>,
    requestStartedAt: number,
    retentionSeconds: number,
  ) {
    this.#repo = repo;
    this.#earliestVisibleCutoff = openaiResponsesStateCutoff(requestStartedAt, retentionSeconds);
  }

  async lookupItems(query: OpenAIResponsesStatefulItemLookup): Promise<StoredOpenAIResponsesItem[]> {
    const [byId, byItemHash] = await Promise.all([
      this.#repo.openaiResponsesItems.lookupMany(query.apiKeyId, query.ids, this.#earliestVisibleCutoff),
      this.#repo.openaiResponsesItems.lookupManyByItemHash(query.apiKeyId, query.itemHashes, this.#earliestVisibleCutoff),
    ]);
    const rows = new Map<string, StoredOpenAIResponsesItem>();
    for (const row of [...byId, ...byItemHash]) rows.set(scopedOpenAIResponsesKey(row.apiKeyId, row.id), row);
    return [...rows.values()];
  }

  async insertItems(items: readonly StoredOpenAIResponsesItem[]): Promise<void> {
    await this.#repo.openaiResponsesItems.insertMany(items, this.#earliestVisibleCutoff);
  }

  async refreshItems(items: readonly StoredOpenAIResponsesItem[], refreshedAt: number): Promise<void> {
    await this.#repo.openaiResponsesItems.refreshMany(items, refreshedAt, this.#earliestVisibleCutoff);
  }

  async lookupSnapshot(apiKeyId: string, id: string): Promise<StoredOpenAIResponsesSnapshot | null> {
    return await this.#repo.openaiResponsesSnapshots.lookup(apiKeyId, id, this.#earliestVisibleCutoff);
  }

  async insertSnapshot(snapshot: StoredOpenAIResponsesSnapshot): Promise<void> {
    await this.#repo.openaiResponsesSnapshots.insert(snapshot);
  }
}

export class MemoryOpenAIResponsesStatefulBacking implements OpenAIResponsesStatefulBacking {
  readonly #items = new Map<string, StoredOpenAIResponsesItem>();
  readonly #snapshots = new Map<string, StoredOpenAIResponsesSnapshot>();

  lookupItems(query: OpenAIResponsesStatefulItemLookup): Promise<StoredOpenAIResponsesItem[]> {
    const ids = new Set(query.ids);
    const hashes = new Set(query.itemHashes);
    return Promise.resolve([...this.#items.values()]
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
      const existing = pending.get(key) ?? this.#items.get(key);
      if (existing !== undefined) assertSameStoredOpenAIResponsesItem(item, existing);
      else pending.set(key, item);
    }
    for (const [key, item] of pending) this.#items.set(key, cloneStoredOpenAIResponsesItem(item));
    for (const item of quantizedItems) {
      const stored = this.#items.get(scopedOpenAIResponsesKey(item.apiKeyId, item.id))!;
      if (stored.refreshedAt < item.refreshedAt) stored.refreshedAt = item.refreshedAt;
    }
  }

  async refreshItems(items: readonly StoredOpenAIResponsesItem[], refreshedAt: number): Promise<void> {
    const quantizedRefreshedAt = quantizeOpenAIResponsesRefreshedAt(refreshedAt);
    const existing = items.map(item => this.#items.get(scopedOpenAIResponsesKey(item.apiKeyId, item.id)));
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
    const snapshot = this.#snapshots.get(scopedOpenAIResponsesKey(apiKeyId, id));
    return Promise.resolve(snapshot === undefined ? null : cloneStoredOpenAIResponsesSnapshot(snapshot));
  }

  insertSnapshot(snapshot: StoredOpenAIResponsesSnapshot): Promise<void> {
    const quantized = {
      ...snapshot,
      refreshedAt: quantizeOpenAIResponsesRefreshedAt(snapshot.refreshedAt),
    };
    const key = scopedOpenAIResponsesKey(quantized.apiKeyId, quantized.id);
    const existing = this.#snapshots.get(key);
    if (existing === undefined || quantized.refreshedAt > existing.refreshedAt) {
      this.#snapshots.set(key, cloneStoredOpenAIResponsesSnapshot(quantized));
    }
    return Promise.resolve();
  }

  // Scoped strictly to connection-local memory per the OpenResponses spec.
  // https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/src/specifications/2026-04-24.mdx#L127
  evictSnapshot(apiKeyId: string, id: string): void {
    this.#snapshots.delete(scopedOpenAIResponsesKey(apiKeyId, id));
  }
}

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
): OpenAIResponsesWsSession<OpenAIResponsesStatefulStore> => {
  // Connection-local state holds recent turn history even when `store=false`.
  // https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/src/specifications/2026-04-24.mdx#L125
  const local = new MemoryOpenAIResponsesStatefulBacking();
  let activeStore: OpenAIResponsesStatefulStore | undefined;

  return {
    createStore(
      apiKey: OpenAIResponsesStatePolicy,
      requestStartedAt: number,
      store: boolean | undefined,
    ): OpenAIResponsesStatefulStore {
      const durable = createDurableBacking(repo, apiKey, requestStartedAt);
      const writes = store === false || durable === null ? [local] : [local, durable];
      const created = new LayeredOpenAIResponsesStatefulStore({
        apiKeyId: apiKey.id,
        reads: durable === null ? [local] : [local, durable],
        writes,
      });
      activeStore = created;
      return created;
    },
    evictSnapshot(apiKeyId: string, id: string): void {
      local.evictSnapshot(apiKeyId, id);
    },
    async commitInterruptedSnapshot(responseId: string, outputItemIds: readonly string[]): Promise<void> {
      if (activeStore === undefined) return;
      const hasCompaction = outputItemIds.some(id => {
        const row = activeStore?.getItemById(id);
        return row !== undefined
          && isJsonObject(row.payload.item)
          && typeof row.payload.item.type === 'string'
          && isOpenAIResponsesCompactionItem(row.payload.item as { readonly type: string });
      });
      await activeStore.commitSnapshot(responseId, hasCompaction ? 'replace' : 'append', outputItemIds);
    },
  };
};

// Verbatim OpenAI `previous_response_not_found` envelope compared byte-for-byte
// by Codex clients.
// https://github.com/openai/openai-agents-python/issues/2020
export const previousResponseNotFoundProtocolError = (id: string): ProtocolError => ({
  source: 'local',
  status: 400,
  body: {
    error: {
      message: `Previous response with id '${id}' not found.`,
      type: 'invalid_request_error',
      param: 'previous_response_id',
      code: 'previous_response_not_found',
    },
  },
});

export type ExpandPreviousResponseIdResult =
  | { readonly ok: true; readonly payload: CanonicalOpenAIResponsesPayload }
  | { readonly ok: false; readonly previousResponseId: string };

export const expandPreviousResponseId = async (
  payload: CanonicalOpenAIResponsesPayload,
  store: OpenAIResponsesStatefulStore,
): Promise<ExpandPreviousResponseIdResult> => {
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
    },
  };
};

export type HydrateOpenAIResponsesResult =
  | { readonly ok: true; readonly payload: CanonicalOpenAIResponsesPayload }
  | { readonly ok: false; readonly itemId: string };

export const hydrateOpenAIResponsesPayload = (
  payload: CanonicalOpenAIResponsesPayload,
  store: OpenAIResponsesStatefulStore,
): HydrateOpenAIResponsesResult => {
  const hydrated: CanonicalOpenAIResponsesInputItem[] = [];
  for (const item of payload.input) {
    const id = openaiResponsesItemId(item);
    if (id === null) {
      hydrated.push(item);
      continue;
    }
    const stored = store.getItemById(id);
    if (stored === undefined) {
      if (item.type === 'item_reference') {
        return { ok: false, itemId: id };
      }
      hydrated.push(item);
      continue;
    }
    hydrated.push(stored.payload.item as CanonicalOpenAIResponsesInputItem);
  }
  return { ok: true, payload: { ...payload, input: hydrated } };
};

type ResponsesEventResult = Result<OpenAIResponsesStreamEventEx, ProtocolStreamError<HttpStreamError>>;

export const rewriteErrorFailedResponseId = (
  error: ProtocolStreamError<HttpStreamError>,
  responseId: string,
): ProtocolStreamError<HttpStreamError> => {
  if (error.kind !== 'protocol' || error.event === undefined) return error;
  const failed = error.event.failed;
  if (!isJsonObject(failed) || !isJsonObject(failed.response)) return error;
  return {
    ...error,
    event: {
      ...error.event,
      failed: {
        ...failed,
        response: {
          ...failed.response,
          id: responseId,
        },
      },
    },
  };
};

// Persists each complete output item before yielding `response.output_item.done`,
// commits the turn snapshot before yielding `response.completed`/`response.incomplete`,
// and stamps the gateway-owned client response id across every response envelope.
export const wrapOpenAIResponsesClientOutput = async function* (
  events: AsyncIterable<ResponsesEventResult>,
  args: {
    readonly store: OpenAIResponsesStatefulStore;
    readonly responseId: string;
  },
): AsyncGenerator<ResponsesEventResult, void, unknown> {
  const { store, responseId } = args;
  const finalizedOutputIds = new Map<number, string>();
  let sawCompactionItem = false;

  const requireMessageId = (item: OpenAIResponsesOutputItemEx): void => {
    if (item.type === 'message' && (typeof item.id !== 'string' || item.id.length === 0)) {
      throw new TypeError('OpenAI Responses message output has no id');
    }
  };

  const persistFinalizedItem = async (item: OpenAIResponsesOutputItemEx, outputIndex: number): Promise<void> => {
    if (finalizedOutputIds.has(outputIndex)) return;
    const id = openaiResponsesItemId(item);
    if (id === null) throw new TypeError(`OpenAI Responses ${item.type} output has no id`);
    const row: StoredOpenAIResponsesItem = {
      id,
      apiKeyId: store.apiKeyId,
      payload: { item },
      itemHash: await hashOpenAIResponsesItem(item),
      refreshedAt: Date.now(),
    };
    await store.persistOutputItem(row);
    finalizedOutputIds.set(outputIndex, row.id);
  };

  const clientEnvelope = (response: OpenAIResponsesResultEx): OpenAIResponsesResultEx => ({
    ...response,
    id: responseId,
  });

  for await (const item of events) {
    if (!item.ok) {
      yield { ok: false, error: rewriteErrorFailedResponseId(item.error, responseId) };
      return;
    }
    const event = item.value;

    if (event.type === 'response.queued' || event.type === 'response.created' || event.type === 'response.in_progress') {
      yield { ok: true, value: { ...event, response: clientEnvelope(event.response) } };
      continue;
    }

    if (event.type === 'response.output_item.added') {
      requireMessageId(event.item);
      yield item;
      continue;
    }

    if (event.type === 'response.output_item.done') {
      requireMessageId(event.item);
      if (store.writesState) {
        if (isOpenAIResponsesCompactionItem(event.item)) sawCompactionItem = true;
        await persistFinalizedItem(event.item, event.output_index);
      }
      yield item;
      continue;
    }

    if (event.type === 'response.completed' || event.type === 'response.incomplete') {
      event.response.output.forEach(requireMessageId);
      if (store.writesState) {
        const finalizedIds = new Set(finalizedOutputIds.values());
        event.response.output.forEach((outputItem, outputIndex) => {
          const id = openaiResponsesItemId(outputItem);
          if ((id === null || !finalizedIds.has(id)) && !finalizedOutputIds.has(outputIndex)) {
            throw new TypeError(`OpenAI Responses terminal output_index ${outputIndex} arrived before output_item.done`);
          }
        });
        const orderedOutputIds = [...finalizedOutputIds]
          .sort(([left], [right]) => left - right)
          .map(([, id]) => id);
        await store.commitSnapshot(responseId, sawCompactionItem ? 'replace' : 'append', orderedOutputIds);
      }
      yield { ok: true, value: { ...event, response: clientEnvelope(event.response) } };
      return;
    }

    if (event.type === 'response.failed') {
      yield { ok: true, value: { ...event, response: clientEnvelope(event.response) } };
      return;
    }

    yield item;
  }
};

export const syntheticOpenAIResponsesEventsFromResult = async function* (
  result: OpenAIResponsesResultEx,
): AsyncGenerator<ResponsesEventResult, void, unknown> {
  for (const frame of openaiResponsesResultToEvents(result, { genericOutputItems: true })) {
    yield { ok: true, value: frame.event };
  }
};

export const syntheticOpenAIResponsesEventsFromCompaction = async function* (
  result: OpenAIResponsesCompactionResultEx,
): AsyncGenerator<ResponsesEventResult, void, unknown> {
  for (const frame of openaiResponsesResultToEvents(result as unknown as OpenAIResponsesResultEx, {
    genericOutputItems: true,
    terminal: 'response.completed',
  })) {
    yield { ok: true, value: frame.event };
  }
};
