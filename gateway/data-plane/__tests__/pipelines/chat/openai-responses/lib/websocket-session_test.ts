import { describe, expect, it, onTestFinished, vi } from 'vitest';

import {
  createOpenAIResponsesHttpStore,
  createOpenAIResponsesWebSocketSession,
  type OpenAIResponsesWebSocketSession,
} from '../../../../../src/pipelines/chat/openai-responses/lib/session/store.ts';
import { createOpenAIResponsesContentHasher, quantizeOpenAIResponsesRefreshedAt, type Repo } from '@floway-dev/gateway-repo';
import { InMemoryRepo } from '@floway-dev/gateway-repo/testing';
import type {
  CanonicalOpenAIResponsesInputItem,
  OpenAIResponsesOutputItemEx,
} from '@floway-dev/protocols/openai-responses';
import { MemoryFileStore } from '@floway-dev/test-utils';

const fileStore = new MemoryFileStore();

const policy = {
  apiKeyId: 'key_ws',
  retentionSeconds: 0,
  contentHasher: createOpenAIResponsesContentHasher('44'.repeat(32)),
};

// With retention disabled the connection-local backing is the only state.
const openStore = (session: OpenAIResponsesWebSocketSession) =>
  session.createStore({} as Repo, policy, Date.now(), false, fileStore);

const message = (id: string, text: string): OpenAIResponsesOutputItemEx => ({
  type: 'message',
  id,
  role: 'assistant',
  status: 'completed',
  content: [{ type: 'output_text', text, annotations: [] }],
});

const runTurn = async (
  session: OpenAIResponsesWebSocketSession,
  turn: {
    readonly previous?: string;
    readonly input: string;
    readonly output: OpenAIResponsesOutputItemEx;
    readonly responseId: string;
    readonly mode?: 'append' | 'replace';
  },
): Promise<void> => {
  const store = openStore(session);
  if (turn.previous !== undefined) expect(await store.loadSnapshot(turn.previous)).not.toBeNull();
  store.stageInputItems([{ type: 'message', role: 'user', content: turn.input }] as CanonicalOpenAIResponsesInputItem[]);
  const outputId = await store.persistOutputItem(turn.output);
  await store.commitSnapshot(turn.responseId, turn.mode ?? 'append', [outputId]);
};

const isRetained = async (session: OpenAIResponsesWebSocketSession, responseId: string): Promise<boolean> =>
  await openStore(session).loadSnapshot(responseId) !== null;

const holdsItem = async (session: OpenAIResponsesWebSocketSession, id: string): Promise<boolean> => {
  const store = openStore(session);
  await store.loadInputItems([{ type: 'item_reference', id }], []);
  return store.getItemById(id) !== undefined;
};

describe('WebSocket connection-local response state', () => {
  it('skips redundant comparisons across same-day snapshot load and commit while still rejecting conflicting outputs', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 0, 1) });
    onTestFinished(() => { vi.useRealTimers(); });
    const session = createOpenAIResponsesWebSocketSession();
    const assertSameItem = vi.fn(policy.contentHasher.assertSameItem);
    const spyPolicy = {
      ...policy,
      contentHasher: { ...policy.contentHasher, assertSameItem },
    };

    const store = session.createStore({} as Repo, spyPolicy, Date.now(), false, fileStore);
    const id = await store.persistOutputItem(message('msg_1', 'a1'));
    await store.commitSnapshot('resp_1', 'append', [id]);
    expect(assertSameItem).not.toHaveBeenCalled();

    const next = session.createStore({} as Repo, spyPolicy, Date.now(), false, fileStore);
    expect((await next.loadSnapshot('resp_1'))?.itemIds).toEqual([id]);
    next.stageInputItems([
      { type: 'message', id: 'in_1', role: 'user', content: 'q2' } as CanonicalOpenAIResponsesInputItem,
    ]);
    const id2 = await next.persistOutputItem(message('msg_2', 'a2'));
    await next.commitSnapshot('resp_2', 'append', [id2]);
    expect(assertSameItem).not.toHaveBeenCalled();

    const conflict = openStore(session);
    expect((await conflict.loadSnapshot('resp_2'))?.itemIds).toEqual([id, 'in_1', id2]);
    await expect(conflict.persistOutputItem(message(id, 'changed'))).rejects.toThrow('item id collision');

    // A newly staged input ID colliding with a different output in the same turn also rejects.
    conflict.stageInputItems([
      { type: 'message', id: 'in_staged', role: 'user', content: 'original input' } as CanonicalOpenAIResponsesInputItem,
    ]);
    await expect(conflict.persistOutputItem(message('in_staged', 'different output'))).rejects.toThrow('item id collision');
  });

  it('skips same-day durable re-writes on HTTP snapshot load and refreshes without re-inserting on a new UTC day', async () => {
    const day1 = Date.UTC(2026, 0, 1, 12);
    const day2 = Date.UTC(2026, 0, 2, 12);
    vi.useFakeTimers({ toFake: ['Date'], now: day1 });
    onTestFinished(() => { vi.useRealTimers(); });

    const repo = new InMemoryRepo();
    const secret = '44'.repeat(32);
    await repo.apiKeys.save({
      id: 'key_http',
      userId: 1,
      name: 'http key',
      key: 'raw-http-key',
      serverSecret: secret,
      createdAt: '2026-01-01T00:00:00.000Z',
      upstreamIds: null,
      enabled: true,
      deletedAt: null,
      dumpRetentionSeconds: null,
    });
    await repo.clientSettings.save('key', 'key_http', { openaiResponsesRetentionSeconds: 7 * 86400 });
    const httpPolicy = {
      apiKeyId: 'key_http',
      retentionSeconds: 7 * 86400,
      contentHasher: createOpenAIResponsesContentHasher(secret),
    };

    const turn1 = createOpenAIResponsesHttpStore(repo, httpPolicy, Date.now(), true, fileStore);
    turn1.stageInputItems([{ type: 'message', role: 'user', content: 'q1' }] as CanonicalOpenAIResponsesInputItem[]);
    const out1 = await turn1.persistOutputItem(message('msg_1', 'a1'));
    await turn1.commitSnapshot('resp_1', 'append', [out1]);

    const insertItemsSpy = vi.spyOn(repo.openaiResponsesItems, 'insertMany');
    const refreshItemsSpy = vi.spyOn(repo.openaiResponsesItems, 'refreshMany');
    const insertSnapshotSpy = vi.spyOn(repo.openaiResponsesSnapshots, 'insert');

    // Same UTC day: loadSnapshot performs zero durable writes; commitSnapshot inserts only the new input.
    const turn2 = createOpenAIResponsesHttpStore(repo, httpPolicy, Date.now(), true, fileStore);
    expect((await turn2.loadSnapshot('resp_1'))?.itemIds).toHaveLength(2);
    expect(insertItemsSpy).not.toHaveBeenCalled();
    expect(refreshItemsSpy).not.toHaveBeenCalled();
    expect(insertSnapshotSpy).not.toHaveBeenCalled();

    turn2.stageInputItems([{ type: 'message', role: 'user', content: 'q2' }] as CanonicalOpenAIResponsesInputItem[]);
    const out2 = await turn2.persistOutputItem(message('msg_2', 'a2'));
    insertItemsSpy.mockClear();
    await turn2.commitSnapshot('resp_2', 'append', [out2]);
    expect(insertItemsSpy).toHaveBeenCalledTimes(1);
    expect(insertItemsSpy.mock.calls[0]![0]).toHaveLength(1);
    expect(refreshItemsSpy).not.toHaveBeenCalled();
    expect(insertSnapshotSpy).toHaveBeenCalledTimes(1);

    // Next UTC day: loadSnapshot skips insertMany and refreshes stale items + snapshot directly.
    vi.setSystemTime(day2);
    insertItemsSpy.mockClear();
    refreshItemsSpy.mockClear();
    insertSnapshotSpy.mockClear();

    const turn3 = createOpenAIResponsesHttpStore(repo, httpPolicy, Date.now(), true, fileStore);
    const loaded = await turn3.loadSnapshot('resp_2');
    expect(loaded?.itemIds).toHaveLength(4);
    expect(loaded?.refreshedAt).toBe(quantizeOpenAIResponsesRefreshedAt(day2));
    expect(insertItemsSpy).not.toHaveBeenCalled();
    expect(refreshItemsSpy).toHaveBeenCalledTimes(1);
    expect(refreshItemsSpy.mock.calls[0]![0]).toHaveLength(4);
    expect(insertSnapshotSpy).toHaveBeenCalledTimes(1);
  });

  it('backfills connection-local items into durable storage when a WebSocket turn switches from store:false to store:true', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 0, 1, 12) });
    onTestFinished(() => { vi.useRealTimers(); });

    const repo = new InMemoryRepo();
    const secret = '44'.repeat(32);
    await repo.apiKeys.save({
      id: 'key_ws_durable',
      userId: 1,
      name: 'ws key',
      key: 'raw-ws-key',
      serverSecret: secret,
      createdAt: '2026-01-01T00:00:00.000Z',
      upstreamIds: null,
      enabled: true,
      deletedAt: null,
      dumpRetentionSeconds: null,
    });
    await repo.clientSettings.save('key', 'key_ws_durable', { openaiResponsesRetentionSeconds: 7 * 86400 });

    const session = createOpenAIResponsesWebSocketSession();
    const baseHasher = createOpenAIResponsesContentHasher(secret);
    const assertSameItem = vi.fn(baseHasher.assertSameItem);
    const durablePolicy = {
      apiKeyId: 'key_ws_durable',
      retentionSeconds: 7 * 86400,
      contentHasher: { ...baseHasher, assertSameItem },
    };

    const ephemeralTurn = session.createStore(repo, durablePolicy, Date.now(), false, fileStore);
    const out1 = await ephemeralTurn.persistOutputItem(message('msg_local_1', 'ephemeral'));
    await ephemeralTurn.commitSnapshot('resp_local_1', 'append', [out1]);
    expect(await repo.openaiResponsesSnapshots.lookup('key_ws_durable', 'resp_local_1', 0)).toBeNull();

    const durableTurn = session.createStore(repo, durablePolicy, Date.now(), true, fileStore);
    expect((await durableTurn.loadSnapshot('resp_local_1'))?.itemIds).toEqual([out1]);
    // Local backing was not redundantly re-inserted, while durable received the backfill.
    expect(assertSameItem).not.toHaveBeenCalled();
    expect((await repo.openaiResponsesSnapshots.lookup('key_ws_durable', 'resp_local_1', 0))?.itemIds).toEqual([out1]);
    expect((await repo.openaiResponsesItems.lookupMany('key_ws_durable', [out1], 0)).map(row => row.id)).toEqual([out1]);
  });

  it('keeps only the most recent response and the items it references', async () => {
    const session = createOpenAIResponsesWebSocketSession();
    await runTurn(session, { input: 'q1', output: message('msg_1', 'a1'), responseId: 'resp_1' });
    await runTurn(session, { previous: 'resp_1', input: 'q2', output: message('msg_2', 'a2'), responseId: 'resp_2' });

    expect(await isRetained(session, 'resp_1')).toBe(false);
    expect(await isRetained(session, 'resp_2')).toBe(true);
    // The latest snapshot still lists the earlier turn's items.
    expect(await holdsItem(session, 'msg_1')).toBe(true);
    expect(await holdsItem(session, 'msg_2')).toBe(true);
  });

  it('releases everything before a compaction', async () => {
    const session = createOpenAIResponsesWebSocketSession();
    await runTurn(session, { input: 'q1', output: message('msg_1', 'a1'), responseId: 'resp_1' });
    await runTurn(session, { previous: 'resp_1', input: 'q2', output: message('msg_2', 'a2'), responseId: 'resp_2' });
    await runTurn(session, {
      previous: 'resp_2',
      input: 'compact',
      output: { type: 'compaction', id: 'cmp_1', encrypted_content: 'opaque' } as OpenAIResponsesOutputItemEx,
      responseId: 'resp_3',
      mode: 'replace',
    });

    expect(await isRetained(session, 'resp_2')).toBe(false);
    expect(await holdsItem(session, 'msg_1')).toBe(false);
    expect(await holdsItem(session, 'msg_2')).toBe(false);
    expect(await holdsItem(session, 'cmp_1')).toBe(true);
  });

  it('releases the response and the items of an abandoned turn when a failed turn evicts the previous response', async () => {
    const session = createOpenAIResponsesWebSocketSession();
    await runTurn(session, { input: 'q1', output: message('msg_1', 'a1'), responseId: 'resp_1' });

    // A turn that streamed an output item and then failed before committing.
    await openStore(session).persistOutputItem(message('msg_abandoned', 'partial'));
    session.evictSnapshot('key_ws', 'resp_1');

    expect(await isRetained(session, 'resp_1')).toBe(false);
    expect(await holdsItem(session, 'msg_1')).toBe(false);
    expect(await holdsItem(session, 'msg_abandoned')).toBe(false);
  });

  it('keeps the state of other API keys on the same connection', async () => {
    const session = createOpenAIResponsesWebSocketSession();
    await runTurn(session, { input: 'q1', output: message('msg_1', 'a1'), responseId: 'resp_1' });

    const other = session.createStore({} as Repo, { ...policy, apiKeyId: 'key_other' }, Date.now(), false, fileStore);
    await other.persistOutputItem(message('msg_other', 'a'));
    await other.commitSnapshot('resp_other', 'append', ['msg_other']);

    expect(await isRetained(session, 'resp_1')).toBe(true);
    expect(await session.createStore({} as Repo, { ...policy, apiKeyId: 'key_other' }, Date.now(), false, fileStore).loadSnapshot('resp_other')).not.toBeNull();
  });
});
