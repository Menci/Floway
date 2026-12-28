import { describe, expect, it, onTestFinished, vi } from 'vitest';

import {
  createOpenAIResponsesWebSocketSession,
  type OpenAIResponsesWebSocketSession,
} from '../../../../../src/pipelines/chat/openai-responses/lib/session/store.ts';
import { createOpenAIResponsesContentHasher, type Repo } from '@floway-dev/gateway-repo';
import type {
  CanonicalOpenAIResponsesInputItem,
  OpenAIResponsesOutputItemEx,
} from '@floway-dev/protocols/openai-responses';

const policy = {
  apiKeyId: 'key_ws',
  retentionSeconds: 0,
  contentHasher: createOpenAIResponsesContentHasher('44'.repeat(32)),
};

// With retention disabled the connection-local backing is the only state.
const openStore = (session: OpenAIResponsesWebSocketSession) =>
  session.createStore({} as Repo, policy, Date.now(), false);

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
  it('skips self-comparisons at snapshot commit but still rejects conflicting outputs', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 0, 1) });
    onTestFinished(() => { vi.useRealTimers(); });
    const session = createOpenAIResponsesWebSocketSession();
    const assertSameItem = vi.fn(policy.contentHasher.assertSameItem);
    const store = session.createStore({} as Repo, {
      ...policy,
      contentHasher: { ...policy.contentHasher, assertSameItem },
    }, Date.now(), false);

    const id = await store.persistOutputItem(message('msg_1', 'a1'));
    await store.commitSnapshot('resp_1', 'append', [id]);
    expect(assertSameItem).not.toHaveBeenCalled();

    const next = openStore(session);
    expect((await next.loadSnapshot('resp_1'))?.itemIds).toEqual([id]);
    await expect(next.persistOutputItem(message(id, 'changed'))).rejects.toThrow('item id collision');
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

    const other = session.createStore({} as Repo, { ...policy, apiKeyId: 'key_other' }, Date.now(), false);
    await other.persistOutputItem(message('msg_other', 'a'));
    await other.commitSnapshot('resp_other', 'append', ['msg_other']);

    expect(await isRetained(session, 'resp_1')).toBe(true);
    expect(await session.createStore({} as Repo, { ...policy, apiKeyId: 'key_other' }, Date.now(), false).loadSnapshot('resp_other')).not.toBeNull();
  });
});
