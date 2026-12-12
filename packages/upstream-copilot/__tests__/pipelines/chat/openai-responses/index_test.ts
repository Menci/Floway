import { expect, test } from 'vitest';

import { clearInProcessCopilotTokenCache } from '../../../../src/auth.ts';
import { MAX_CONSECUTIVE_WHITESPACE } from '../../../../src/pipelines/chat/common/lib/whitespace-overflow.ts';
import { copilotOpenAIResponsesPipeline } from '../../../../src/pipelines/chat/openai-responses/index.ts';
import { unwrapCopilotItemId } from '../../../../src/pipelines/chat/openai-responses/lib/item-id-carrier.ts';
import { stubCopilotServices } from '../../../helpers.ts';
import type { Result } from '@floway-dev/pipeline';
import {
  isOpenAIResponsesCompactionItem,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import {
  assertEquals,
  assertRejects,
  jsonResponse,
  runPipeline,
  sseResponse,
  stubUpstreamModel,
  stubUpstreamRuntimeRepo,
  stubUpstreamSnapshot,
  testFetcher,
  withMockedFetch,
} from '@floway-dev/test-utils';
import { UpstreamContractError, type OperationStreamError } from '@floway-dev/upstream';

const copilotSnapshot = () => stubUpstreamSnapshot({
  id: 'up_copilot_resp',
  kind: 'copilot',
  version: 1,
  config: {
    githubHost: 'github.com',
    githubToken: 'ghu_resp_test',
    user: { id: 1, login: 'tester', name: null, avatar_url: '' },
  },
});

const copilotRepo = (snapshot = copilotSnapshot()) => stubUpstreamRuntimeRepo({
  upstreams: {
    getById: async () => ({
      id: snapshot.id,
      kind: 'copilot',
      name: 'Copilot responses',
      enabled: true,
      usageRefreshIntervalMinutes: 0,
      sortOrder: 0,
      createdAt: '2026-03-15T00:00:00.000Z',
      updatedAt: '2026-03-15T00:00:00.000Z',
      state: null,
      flagOverrides: {},
      disabledPublicModelIds: [],
      proxyFallbackList: [],
      modelPrefix: null,
      hue: 210,
      config: snapshot.config,
      version: snapshot.version,
    }),
    saveState: async () => {},
  },
});

const tokenResponse = () => jsonResponse({
  token: 'tok-resp',
  expires_at: 4_102_444_800,
  refresh_in: 3600,
  endpoints: { api: 'https://api.individual.githubcopilot.com' },
});

const sseEvent = (data: unknown): string => `event: ${(data as { type: string }).type}\ndata: ${JSON.stringify(data)}\n\n`;

test('openaiResponses applies whitespace-overflow guard and Item-ID Membrane (including refusal events) across response streams', async () => {
  clearInProcessCopilotTokenCache();
  const snapshot = copilotSnapshot();
  const repo = copilotRepo(snapshot);
  const model = stubUpstreamModel({
    id: 'gpt-5.4',
    upstreamModelId: 'gpt-5.4',
    endpoints: { openaiResponses: {} },
    upstreamData: {
      rawModels: [
        { id: 'gpt-5.4', supported_endpoints: ['/responses'] },
        { id: 'gpt-5.4-1m', supported_endpoints: ['/responses'], capabilities: { limits: { max_context_window_tokens: 1_000_000 } } },
      ],
    },
  });

  const refusalStream =
    sseEvent({
      type: 'response.output_item.added',
      output_index: 0,
      item: { type: 'message', id: 'raw_msg_1', status: 'in_progress', role: 'assistant', content: [] },
    })
    + sseEvent({
      type: 'response.refusal.delta',
      output_index: 0,
      content_index: 0,
      item_id: 'raw_msg_1',
      delta: 'nope',
    })
    + sseEvent({
      type: 'response.refusal.done',
      output_index: 0,
      content_index: 0,
      item_id: 'raw_msg_1',
      refusal: 'nope',
    });

  const overflowStream =
    sseEvent({
      type: 'response.output_item.added',
      output_index: 0,
      item: { type: 'function_call', id: 'raw_fc_1', call_id: 'call_1', name: 'noop', arguments: '', status: 'in_progress' },
    })
    + sseEvent({
      type: 'response.function_call_arguments.delta',
      output_index: 0,
      item_id: 'raw_fc_1',
      delta: '\n'.repeat(MAX_CONSECUTIVE_WHITESPACE + 1),
    })
    + sseEvent({
      type: 'response.function_call_arguments.delta',
      output_index: 0,
      item_id: 'raw_fc_1',
      delta: '\n\n\n',
    });

  let call = 0;
  let sentModel: unknown;
  await withMockedFetch(async request => {
    const url = new URL(request.url);
    if (url.pathname === '/copilot_internal/v2/token') return tokenResponse();
    if (url.pathname === '/responses') {
      call += 1;
      if (call === 1) {
        sentModel = ((await request.json()) as Record<string, unknown>).model;
      }
      return sseResponse(call === 1 ? refusalStream : overflowStream);
    }
    throw new Error(`Unhandled fetch ${request.url}`);
  }, async () => {
    // 1. Fast fallback with no -fast variant picks base gpt-5.4 (NOT gpt-5.4-1m!), and rewrites refusal item_ids.
    const events1: OpenAIResponsesStreamEventEx[] = [];
    await runPipeline(
      copilotOpenAIResponsesPipeline,
      { upstream: snapshot, model, payload: { input: [], service_tier: 'priority' }, action: 'generate' },
      stubCopilotServices({ http: { fetcher: () => testFetcher }, repo }),
      {
        onResponse: async (res, host) => {
          if (!res.response.ok) throw new Error('expected ok');
          for await (const item of host.open(res.response.value.body)) {
            if (item.ok) events1.push(item.value);
          }
        },
      },
    );
    assertEquals(sentModel, 'gpt-5.4');
    const added = events1.find(e => e.type === 'response.output_item.added');
    const refusalDelta = events1.find(e => e.type === 'response.refusal.delta');
    const refusalDone = events1.find(e => e.type === 'response.refusal.done');
    if (added?.type !== 'response.output_item.added' || refusalDelta?.type !== 'response.refusal.delta' || refusalDone?.type !== 'response.refusal.done') {
      throw new Error('expected refusal events');
    }
    expect(added.item.id).toMatch(/^msg_[0-9a-f]{32}$/);
    expect(refusalDelta.item_id).toBe(added.item.id);
    expect(refusalDone.item_id).toBe(added.item.id);

    // 2. Whitespace overflow emits in-band error event and discards remaining frames.
    const events2: Result<OpenAIResponsesStreamEventEx, OperationStreamError>[] = [];
    await runPipeline(
      copilotOpenAIResponsesPipeline,
      { upstream: snapshot, model, payload: { input: [] }, action: 'generate' },
      stubCopilotServices({ http: { fetcher: () => testFetcher }, repo }),
      {
        onResponse: async (res, host) => {
          if (!res.response.ok) throw new Error('expected ok');
          for await (const item of host.open(res.response.value.body)) events2.push(item);
        },
      },
    );
    assertEquals(events2.length, 2);
    const second = events2[1];
    if (!second?.ok) throw new Error('expected in-band error event');
    assertEquals(second.value.type, 'error');
  });
});

test('openaiResponses compact action synthesizes SSE compaction stream, wraps compaction ids, omits dialStartedAt, and rejects malformed responses', async () => {
  clearInProcessCopilotTokenCache();
  const snapshot = copilotSnapshot();
  const repo = copilotRepo(snapshot);
  const model = stubUpstreamModel({
    id: 'gpt-5.4',
    upstreamModelId: 'gpt-5.4',
    endpoints: { openaiResponses: {} },
    upstreamData: { rawModels: [{ id: 'gpt-5.4', supported_endpoints: ['/responses'] }] },
  });

  let call = 0;
  await withMockedFetch(request => {
    const url = new URL(request.url);
    if (url.pathname === '/copilot_internal/v2/token') return tokenResponse();
    if (url.pathname === '/responses') {
      call += 1;
      if (call === 1) {
        return jsonResponse({
          id: 'resp_cmp',
          object: 'response',
          model: 'gpt-5.4',
          status: 'completed',
          output: [{ type: 'compaction', id: 'cmp_raw', encrypted_content: 'compact blob' }],
          incomplete_details: null,
          error: null,
        });
      }
      if (call === 2) {
        return jsonResponse({ id: 'resp_bad', object: 'response' });
      }
      if (call === 3) {
        return jsonResponse(['not-an-object']);
      }
      return jsonResponse({
        id: 'resp_empty',
        object: 'response',
        model: 'gpt-5.4',
        status: 'completed',
        output: [],
        incomplete_details: null,
        error: null,
      });
    }
    throw new Error(`Unhandled fetch ${request.url}`);
  }, async () => {
    const compactEvents: OpenAIResponsesStreamEventEx[] = [];
    const { response } = await runPipeline(
      copilotOpenAIResponsesPipeline,
      {
        upstream: snapshot,
        model,
        action: 'compact',
        payload: {
          input: [{ type: 'message', role: 'user', content: 'remember this' }],
        },
      },
      stubCopilotServices({ http: { fetcher: () => testFetcher }, repo }),
      {
        onResponse: async (res, host) => {
          if (!res.response.ok) throw new Error('expected compaction ok');
          for await (const item of host.open(res.response.value.body)) {
            if (item.ok) compactEvents.push(item.value);
          }
        },
      },
    );
    expect(response['outbound.http.dialStartedAt']).toBeUndefined();
    const terminal = compactEvents.find(event => event.type === 'response.completed');
    if (terminal?.type !== 'response.completed') throw new Error('expected response.completed');
    const result = terminal.response;
    assertEquals(result.object, 'response.compaction');
    assertEquals(result.output.length, 2);
    const compaction = result.output[1]!;
    if (!isOpenAIResponsesCompactionItem(compaction) || typeof compaction.encrypted_content !== 'string') {
      throw new Error('expected compaction item');
    }
    expect(compaction.id).toMatch(/^cmp_[0-9a-f]{32}$/);
    const doneCompaction = compactEvents.find(
      event => event.type === 'response.output_item.done' && event.output_index === 1,
    );
    if (doneCompaction?.type !== 'response.output_item.done') throw new Error('expected compaction output_item.done');
    expect(doneCompaction.item.id).toBe(compaction.id);
    expect(unwrapCopilotItemId(compaction.encrypted_content)).toMatchObject({
      kind: 'owned',
      value: 'compact blob',
      id: 'cmp_raw',
    });

    // Missing output array returns transport OperationError carrying UpstreamContractError.
    const missingOutput = await runPipeline(
      copilotOpenAIResponsesPipeline,
      { upstream: snapshot, model, payload: { input: [] }, action: 'compact' },
      stubCopilotServices({ http: { fetcher: () => testFetcher }, repo }),
    );
    expect(missingOutput.response.response.ok).toBe(false);
    if (missingOutput.response.response.ok) throw new Error('expected transport error');
    expect(missingOutput.response.response.error.kind).toBe('transport');
    if (missingOutput.response.response.error.kind === 'transport') {
      expect(missingOutput.response.response.error.head?.status).toBe(200);
      expect(missingOutput.response.response.error.error).toBeInstanceOf(UpstreamContractError);
    }

    // Non-object JSON returns transport OperationError carrying UpstreamContractError.
    const nonObject = await runPipeline(
      copilotOpenAIResponsesPipeline,
      { upstream: snapshot, model, payload: { input: [] }, action: 'compact' },
      stubCopilotServices({ http: { fetcher: () => testFetcher }, repo }),
    );
    expect(nonObject.response.response.ok).toBe(false);
    if (nonObject.response.response.ok) throw new Error('expected transport error');
    expect(nonObject.response.response.error.kind).toBe('transport');
    if (nonObject.response.response.error.kind === 'transport') {
      expect(nonObject.response.response.error.head?.status).toBe(200);
      expect(nonObject.response.response.error.error).toBeInstanceOf(UpstreamContractError);
    }

    // Zero compaction items throws loudly.
    await assertRejects(
      () => runPipeline(
        copilotOpenAIResponsesPipeline,
        { upstream: snapshot, model, payload: { input: [] }, action: 'compact' },
        stubCopilotServices({ http: { fetcher: () => testFetcher }, repo }),
      ),
      Error,
      'no compaction output item',
    );
  });
});
