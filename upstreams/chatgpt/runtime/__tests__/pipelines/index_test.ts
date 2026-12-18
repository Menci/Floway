import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import {
  CHATGPT_CLI_VERSION,
  CHATGPT_OPENAI_RESPONSES_WS_BETA_HEADER,
  CHATGPT_ORIGINATOR,
  CHATGPT_RESPONSES_LITE_CLIENT_METADATA_KEY,
  CHATGPT_RESPONSES_LITE_HEADER,
  CHATGPT_USER_AGENT,
} from '../../src/constants.ts';
import { chatgptPipelines } from '../../src/pipelines/index.ts';
import * as responsesLite from '../../src/responses-lite.ts';
import type {
  ChatGPTAccessTokenEntry,
  ChatGPTAccountCredential,
  ChatGPTQuotaSnapshotEntryMap,
  ChatGPTUpstreamState,
} from '../../src/state.ts';
import { createUpstreamStateRepoStub } from '../upstream-state-repo.ts';
import { WebSocketUpgradeRejectedError } from '@floway-dev/http';
import {
  createLazyText,
  encodeBase64,
  encodeHex,
  type LazyTextBlobStore,
  type TextValue,
} from '@floway-dev/json-shared';
import { getHeader, isStream, type HttpHeaders } from '@floway-dev/pipeline';
import type {
  CanonicalOpenAIResponsesInputItem,
  OpenAIResponsesCompactionItemEx,
  OpenAIResponsesResultEx,
  OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import { MemoryFileStore, readJsonRequest, runPipeline, testFetcher } from '@floway-dev/test-utils';
import {
  toUpstreamSnapshot,
  UpstreamContractError,
  type HttpCaptureRequest,
  type ProtocolOpMap,
  type UpstreamPipelineMap,
  type UpstreamEgressWebSocketService,
  type OperationResponse,
  type UpstreamRecord,
  type UpstreamRuntimeRepo,
} from '@floway-dev/upstream';
import {
  createTestEgressWebSocketService,
  stubUpstreamModel,
  stubUpstreamResponsesSession,
  stubUpstreamServices,
  type UpstreamPipelineRequest,
} from '@floway-dev/upstream/testing';

type ChatGPTOp = keyof typeof chatgptPipelines;

const upstreamId = 'up_chatgpt_e2e';
const UUID_V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const farFutureMs = Date.now() + 24 * 60 * 60 * 1000;

const farFutureAccessToken: ChatGPTAccessTokenEntry = {
  token: 'at_kv',
  expiresAt: farFutureMs,
  refreshedAt: 'now',
};

const activeAccount: ChatGPTAccountCredential = {
  chatgptAccountId: 'acc',
  refresh_token: 'rt_v1',
  state: 'active',
  state_updated_at: '2026-01-01T00:00:00Z',
  openaiDeviceId: '11111111-2222-4333-8444-555555555555',
  accessToken: farFutureAccessToken,
  quotaSnapshot: null,
};

const makeRecord = (state: ChatGPTUpstreamState): UpstreamRecord & { version: number } => ({
  id: upstreamId,
  kind: 'chatgpt',
  name: 'ChatGPT',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  config: { accounts: [{ email: 'a@b.com', chatgptAccountId: 'acc', chatgptUserId: 'usr', planType: 'plus' }] },
  state,
  optionOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
  version: 1,
});

const model = stubUpstreamModel({ id: 'gpt-5.4', upstreamModelId: 'gpt-5.4', display_name: 'gpt-5.4', endpoints: { openaiResponses: {} } });
const liteModel = stubUpstreamModel({
  id: 'future-lite-model',
  upstreamModelId: 'future-lite-model',
  endpoints: { openaiResponses: {} },
  upstreamData: { useResponsesLite: true },
});
const imageModel = stubUpstreamModel({
  id: 'gpt-image-2',
  upstreamModelId: 'gpt-image-2',
  display_name: 'GPT-Image-2',
  kind: 'image',
  endpoints: { openaiImagesGenerations: {}, openaiImagesEdits: {} },
});

const idToken = (planType = 'plus'): string => [
  Buffer.from('{}').toString('base64url'),
  Buffer.from(JSON.stringify({
    email: 'a@b.com',
    'https://api.openai.com/auth': {
      chatgpt_account_id: 'acc',
      chatgpt_user_id: 'usr',
      chatgpt_plan_type: planType,
    },
  })).toString('base64url'),
  Buffer.from('signature').toString('base64url'),
].join('.');

let currentRecord: UpstreamRecord & { version: number };
let runtimeRepo: UpstreamRuntimeRepo;

const seedAccount = (overrides: Partial<ChatGPTAccountCredential> = {}): void => {
  currentRecord = makeRecord({ accounts: [{ ...activeAccount, ...overrides }] });
};

const readQuotaEntry = (): ChatGPTQuotaSnapshotEntryMap | null =>
  (currentRecord.state as ChatGPTUpstreamState).accounts[0].quotaSnapshot;

beforeEach(() => {
  vi.useRealTimers();
  seedAccount();
  runtimeRepo = {
    recordUpstreamMetric: async () => {},
    upstreams: createUpstreamStateRepoStub(() => currentRecord, state => {
      currentRecord = { ...currentRecord, state: state as ChatGPTUpstreamState };
    }),
  };
});

afterEach(() => vi.restoreAllMocks());

const runOp = async <Op extends ChatGPTOp>(
  op: Op,
  args: Omit<UpstreamPipelineRequest<Op>, 'upstream' | 'inbound.http.headers'> & {
    readonly headers?: HttpHeaders;
    readonly capturedRequests?: HttpCaptureRequest[];
    readonly fileStore?: LazyTextBlobStore;
    readonly egressWebSocket?: UpstreamEgressWebSocketService;
  },
): Promise<{
  readonly response: OperationResponse<Op>;
  readonly events: OpenAIResponsesStreamEventEx[];
  readonly background: readonly PromiseSettledResult<unknown>[];
}> => {
  const events: OpenAIResponsesStreamEventEx[] = [];
  const capture = args.capturedRequests === undefined
    ? undefined
    : (request: HttpCaptureRequest) => {
        args.capturedRequests!.push(request);
        return {
          recordResponse: () => {},
          recordChunk: () => {},
          finish: () => {},
          cancel: () => {},
          fail: () => {},
        };
      };

  const pipelineMap: UpstreamPipelineMap = chatgptPipelines;
  const pipeline = pipelineMap[op];
  if (pipeline === undefined) throw new Error(`Missing ChatGPT pipeline for ${op}`);
  const { headers, capturedRequests: _capturedRequests, fileStore, egressWebSocket, ...rest } = args;
  const request = {
    ...rest,
    'inbound.http.headers': headers ?? [],
    upstream: toUpstreamSnapshot(currentRecord),
  } as UpstreamPipelineRequest<Op>;

  const result = await runPipeline(
    pipeline,
    request,
    stubUpstreamServices({
      http: {
        fetcher: () => testFetcher,
        ...(capture === undefined ? {} : { capture }),
      },
      repo: runtimeRepo,
      responsesSession: stubUpstreamResponsesSession(),
      ...(egressWebSocket === undefined ? {} : { egressWebSocket }),
      ...(fileStore === undefined ? {} : { fileStore }),
    }),
    {
      onResponse: async (res, host) => {
        if (res.response.ok && isStream(res.response.value.body)) {
          for await (const item of host.open(res.response.value.body)) {
            if (!item.ok) throw new Error(`Stream failed: ${JSON.stringify(item.error)}`);
            events.push(item.value as OpenAIResponsesStreamEventEx);
          }
        }
      },
    },
  );

  return {
    response: result.response,
    events,
    background: result.background,
  };
};

const sseResponse = (status = 200): Response => new Response(
  new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode('event: response.created\ndata: {"type":"response.created","response":{"id":"r","object":"response","model":"gpt-5.4","status":"in_progress","output":[],"incomplete_details":null,"error":null}}\n\n'));
      c.enqueue(new TextEncoder().encode('event: response.completed\ndata: {"type":"response.completed","response":{"id":"r","object":"response","model":"gpt-5.4","status":"completed","output":[],"incomplete_details":null,"error":null}}\n\n'));
      c.close();
    },
  }),
  {
    status,
    headers: new Headers({
      'content-type': 'text/event-stream',
      'x-codex-active-limit': 'premium',
      'x-codex-plan-type': 'plus',
      'x-codex-primary-used-percent': '42',
      'x-codex-primary-window-minutes': '300',
      'x-codex-primary-reset-after-seconds': '18000',
    }),
  },
);

const sseEventsResponse = (events: Record<string, unknown>[]): Response => new Response(
  `${events.map(event => `event: ${event.type as string}\ndata: ${JSON.stringify(event)}\n\n`).join('')}data: [DONE]\n\n`,
  { headers: { 'content-type': 'text/event-stream', [CHATGPT_RESPONSES_LITE_HEADER]: 'true', 'x-upstream-custom': 'retained' } },
);

const compactJsonResponse = (): Response => new Response(JSON.stringify({
  id: 'resp_x',
  object: 'response.compaction',
  output: [{ id: 'cmp_x', type: 'compaction', encrypted_content: 'FULL_BLOB' }],
  usage: { input_tokens: 550, output_tokens: 167, total_tokens: 717 },
}), {
  status: 200,
  headers: new Headers({
    'content-type': 'application/json',
    'x-codex-primary-used-percent': '42',
    'x-codex-primary-window-minutes': '300',
    'x-codex-primary-reset-after-seconds': '18000',
  }),
});

const errorJson = (status: number, body: unknown, extraHeaders: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: new Headers({ 'content-type': 'application/json', ...extraHeaders }) });

describe('ChatGPT composed pipelines — openaiResponses (generate & compact)', () => {
  test.each(['ultra', 'persistent'])('leaves validation of an explicit %s effort to ChatGPT', async effort => {
    const error = { error: { type: 'invalid_request_error', message: `Unsupported effort ${effort}` } };
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(errorJson(400, error));
    const { response } = await runOp('openaiResponses', {
      model, action: 'generate', payload: { input: [], reasoning: { effort } },
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(await readJsonRequest(fetchSpy.mock.calls[0]![1] as RequestInit)).toMatchObject({ reasoning: { effort } });
    expect(response.response).toMatchObject({ ok: false, error: { head: { status: 400 }, error } });
  });

  test('passes through Codex persistent wire settings and developer instructions', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(sseResponse());
    const reasoning = { effort: 'disabled', context: 'all_turns' };
    const input = [
      { type: 'message', role: 'developer', content: '<persistent_mode>Keep working</persistent_mode>' },
      { type: 'message', role: 'user', content: 'hi' },
    ] satisfies CanonicalOpenAIResponsesInputItem[];
    const { response } = await runOp('openaiResponses', {
      model, action: 'generate', payload: { input, reasoning, stream: true },
    });
    expect(response.response.ok).toBe(true);
    expect(await readJsonRequest(fetchSpy.mock.calls[0]![1] as RequestInit)).toMatchObject({ input, reasoning });
  });

  test('refuses non-active state with synthetic 503', async () => {
    seedAccount({ state: 'session_terminated' });
    const { response } = await runOp('openaiResponses', {
      model,
      action: 'generate',
      payload: { input: [], stream: true },
    });
    expect(response['outbound.http.dialStartedAt']).toBeUndefined();
    expect(response.response.ok).toBe(false);
    if (!response.response.ok) {
      expect(response.response.error.kind).toBe('protocol');
      if (response.response.error.kind === 'protocol') {
        expect(response.response.error.head.status).toBe(503);
      }
    }
  });

  test('rejects inactive account before payload shaping (malformed upstreamData not reached)', async () => {
    const brokenModel = stubUpstreamModel({
      id: 'gpt-5.4',
      upstreamModelId: 'gpt-5.4',
      upstreamData: { useResponsesLite: 'not-a-boolean' },
    });

    seedAccount({ state: 'session_terminated' });
    const inactive = await runOp('openaiResponses', {
      model: brokenModel,
      action: 'generate',
      payload: { input: [], stream: true },
    });
    expect(inactive.response['outbound.http.dialStartedAt']).toBeUndefined();
    expect(inactive.response.response.ok).toBe(false);
    if (!inactive.response.response.ok && inactive.response.response.error.kind === 'protocol') {
      expect(inactive.response.response.error.head.status).toBe(503);
    }
  });

  test('reads session_id hint header into canonical session-id without leaking underscore header onto the wire', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(sseResponse());
    await runOp('openaiResponses', {
      model,
      action: 'generate',
      headers: [
        ['session_id', 'underscore-session'],
        ['x-codex-image-turn-id', 'img-turn-drop'],
      ],
      payload: { input: [], stream: true },
    });

    const headers = new Headers((fetchSpy.mock.calls[0]![1] as RequestInit).headers);
    expect(headers.get('session-id')).toBe('underscore-session');
    expect(headers.get('session_id')).toBeNull();
    expect(headers.get('x-codex-image-turn-id')).toBeNull();
  });

  test('replaces the same quota family on success while preserving unrelated families', async () => {
    const until = new Date(Date.now() + 4 * 24 * 60 * 60 * 1000).toISOString();
    const unrelated = { fetchedAt: 1, data: { observed_at: '2026-06-05T00:00:00.000Z', active_limit: 'other', primary_used_percent: 100, ratelimited_until: until } };
    seedAccount({
      quotaSnapshot: {
        premium: {
          fetchedAt: new Date('2026-06-05T00:00:00.000Z').getTime(),
          data: { observed_at: '2026-06-05T00:00:00.000Z', active_limit: 'premium', primary_used_percent: 100, primary_reset_after_at: until, ratelimited_until: until },
        },
        other: unrelated,
      },
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(sseResponse());
    const { response } = await runOp('openaiResponses', {
      model,
      action: 'generate',
      payload: { input: [], stream: true },
    });
    expect(response.response.ok).toBe(true);
    expect(readQuotaEntry()?.premium.data.primary_used_percent).toBe(42);
    expect(readQuotaEntry()?.premium.data.ratelimited_until).toBeUndefined();
    expect(readQuotaEntry()?.other).toEqual(unrelated);
  });

  test('restores omitted native compaction items from output_item.done', async () => {
    const item: OpenAIResponsesCompactionItemEx = {
      type: 'compaction',
      id: 'cmp_native',
      encrypted_content: 'OPAQUE_NATIVE_BLOB',
      metadata: { turn_id: 'turn_native' },
      internal_chat_message_metadata_passthrough: { turn_id: 'turn_native' },
    };
    const terminal: OpenAIResponsesResultEx = {
      id: 'resp_native',
      object: 'response',
      model: model.id,
      status: 'completed',
      output: [],
      error: null,
      incomplete_details: null,
      usage: { input_tokens: 15, output_tokens: 25, total_tokens: 40 },
    };
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(sseEventsResponse([
      { type: 'response.created', response: { ...terminal, status: 'in_progress' } },
      { type: 'response.in_progress', response: { ...terminal, status: 'in_progress' } },
      { type: 'response.output_item.added', output_index: 0, item },
      { type: 'response.compaction.compacting', item_id: item.id, output_index: 0 },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: terminal },
    ]));

    const { events } = await runOp('openaiResponses', {
      model,
      action: 'generate',
      payload: {
        input: [{ type: 'compaction_trigger' } as unknown as CanonicalOpenAIResponsesInputItem],
        stream: true,
      },
    });
    expect(events[0]).toMatchObject({ type: 'response.created', response: { output: [], status: 'in_progress' } });
    expect(events[3]).toMatchObject({ type: 'response.compaction.compacting', item_id: item.id });
    expect(events[4]).toMatchObject({ type: 'response.output_item.done', output_index: 0, item });
    expect(events[5]).toMatchObject({ type: 'response.completed', response: { ...terminal, output: [item] } });
  });

  test('projects moved Lite top-level fields and tolerates missing SSE content-type, while rejecting present text/html with UpstreamContractError (Q3)', async () => {
    const tool = { type: 'function' as const, name: 'lookup', parameters: { type: 'object' } };
    const wireCall = { type: 'function_call' as const, id: 'fc_1', call_id: 'call_1', name: 'lookup', namespace: 'functions', arguments: '{}', status: 'completed' as const, future: 'retained' };
    const opaque = { type: 'reasoning', id: 'rs_opaque', summary: [], encrypted_content: 'opaque+encrypted==' };
    const wireResponse = {
      id: 'resp_1', object: 'response', model: liteModel.id, status: 'completed', error: null, incomplete_details: null,
      output: [wireCall, opaque], instructions: null, tools: [], parallel_tool_calls: false,
      reasoning: { effort: 'medium', summary: 'detailed', context: 'all_turns' },
      service_tier: 'future_tier', tool_choice: 'auto',
    };
    const upstream = sseEventsResponse([
      { type: 'response.output_item.added', output_index: 0, item: wireCall },
      { type: 'response.output_item.done', output_index: 0, item: wireCall },
      { type: 'response.completed', response: wireResponse },
    ]);
    upstream.headers.delete('content-type');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(upstream);

    const { response, events } = await runOp('openaiResponses', {
      model: liteModel,
      action: 'generate',
      headers: [[CHATGPT_RESPONSES_LITE_HEADER, 'false']],
      payload: {
        input: [],
        instructions: 'Base',
        tools: [tool],
        parallel_tool_calls: true,
        reasoning: { effort: 'low', context: 'current_turn' },
        client_metadata: { [CHATGPT_RESPONSES_LITE_CLIENT_METADATA_KEY]: 'false', retained: { future: true } },
        stream: true,
      } as unknown as ProtocolOpMap['openaiResponses']['request']['payload'],
    });

    expect(response.response.ok).toBe(true);
    if (response.response.ok) {
      expect(getHeader(response.response.value.head.headers, CHATGPT_RESPONSES_LITE_HEADER)).toBe('true');
    }
    expect(events[2]).toMatchObject({
      type: 'response.completed',
      response: { ...wireResponse, tools: [tool], instructions: 'Base' },
    });

    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(url).toBe('https://chatgpt.com/backend-api/codex/responses');
    const wireHeaders = new Headers((init as RequestInit).headers);
    expect(wireHeaders.get(CHATGPT_RESPONSES_LITE_HEADER)).toBe('true');
    const wireBody = await readJsonRequest(init as RequestInit) as Record<string, unknown>;
    expect(wireBody).not.toHaveProperty('tools');
    expect(wireBody).not.toHaveProperty('instructions');
    expect(wireBody.parallel_tool_calls).toBe(false);
    expect(wireBody.reasoning).toEqual({ effort: 'low', context: 'all_turns' });
    expect(wireBody.client_metadata).toMatchObject({ retained: { future: true } });
    expect(wireBody.client_metadata).not.toHaveProperty(CHATGPT_RESPONSES_LITE_CLIENT_METADATA_KEY);

    // Present non-SSE media type (e.g. text/html) MUST NOT be overwritten — returns transport OperationError carrying UpstreamContractError.
    fetchSpy.mockResolvedValueOnce(new Response('<html>Cloudflare challenge</html>', {
      status: 200,
      headers: { 'content-type': 'text/html' },
    }));
    const htmlRes = await runOp('openaiResponses', {
      model,
      action: 'generate',
      payload: { input: [], stream: true },
    });
    expect(htmlRes.response.response.ok).toBe(false);
    if (htmlRes.response.response.ok) throw new Error('expected transport error');
    expect(htmlRes.response.response.error.kind).toBe('transport');
    if (htmlRes.response.response.error.kind === 'transport') {
      expect(htmlRes.response.response.error.head?.status).toBe(200);
      expect(htmlRes.response.response.error.error).toBeInstanceOf(UpstreamContractError);
    }
  });

  test('openaiResponses compact reuses prepared bytes and excludes /oauth/token from HTTP capture across 401 retry', async () => {
    const tool = { type: 'function' as const, name: 'lookup', parameters: { type: 'object' } };
    const encodeSpy = vi.spyOn(responsesLite, 'encodeChatGPTResponsesLiteRequest');
    const bodies: string[] = [];
    const headersList: Headers[] = [];
    const capturedRequests: HttpCaptureRequest[] = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (String(url).includes('/oauth/token')) {
        return new Response(JSON.stringify({ access_token: 'at_retry', refresh_token: 'rt_retry', expires_in: 600, id_token: idToken() }));
      }
      bodies.push(await new Response(init?.body).text());
      headersList.push(new Headers(init?.headers));
      if (bodies.length === 1) {
        return errorJson(401, { error: { code: 'expired_token', message: 'expired' } });
      }
      return compactJsonResponse();
    });

    const { response } = await runOp('openaiResponses', {
      model: liteModel,
      action: 'compact',
      payload: {
        input: [],
        tools: [tool],
        instructions: 'Base',
      } as unknown as ProtocolOpMap['openaiResponses']['request']['payload'],
      capturedRequests,
    });

    expect(response.response.ok).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(encodeSpy).toHaveBeenCalledTimes(1);
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toBe(bodies[0]);
    expect(JSON.parse(bodies[0]!).input[0].id).toMatch(/^at_/);
    expect(headersList[0]!.get('thread-id')).toMatch(UUID_V7_RE);
    expect(headersList[0]!.get(CHATGPT_RESPONSES_LITE_HEADER)).toBe('true');
    expect(headersList[1]!.get(CHATGPT_RESPONSES_LITE_HEADER)).toBe('true');
    expect(headersList[0]!.get('authorization')).toBe('Bearer at_kv');
    expect(headersList[1]!.get('authorization')).toBe('Bearer at_retry');
    headersList.forEach(h => h.delete('authorization'));
    expect([...headersList[1]!]).toEqual([...headersList[0]!]);
    // Only the two data-plane calls enter HTTP capture; `/oauth/token` never leaks into dumps.
    expect(capturedRequests).toHaveLength(2);
    expect(capturedRequests.every(req => !req.url.includes('/oauth/token'))).toBe(true);
  });

  test('ignores unrelated inbound headers (including originator) and resolves turn metadata from body before header', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(sseResponse());
    const toolNamespacesInfo = { namespaces: [{ name: 'shell', tools: ['exec'] }] };
    await runOp('openaiResponses', {
      model,
      action: 'generate',
      headers: [
        ['cf-connecting-ip', '203.0.113.10'],
        ['forwarded', 'for=203.0.113.10'],
        ['openai-beta', 'responses=experimental'],
        ['originator', 'downstream-originator'],
        ['session-id', 'header-session'],
        ['user-agent', 'curl/8.7.1'],
        ['version', '1'],
        ['x-client-request-id', 'req-123'],
        ['x-codex-beta-features', 'responses_websockets=2026-02-06'],
        ['x-codex-window-id', 'thread-1:0'],
        ['x-codex-turn-metadata', JSON.stringify({ window_id: 'thread-1:0', request_kind: 'turn' })],
        ['x-real-ip', '203.0.113.10'],
      ],
      payload: {
        input: [],
        stream: true,
        client_metadata: {
          'x-codex-installation-id': 'downstream-installation',
          session_id: 'body-session',
          'x-codex-window-id': 'thread-1:2',
          'x-codex-turn-metadata': JSON.stringify({
            window_id: 'thread-1:2',
            request_kind: 'compaction',
            tool_namespaces_info: toolNamespacesInfo,
            thread_source: 'user',
          }),
        },
      } as unknown as ProtocolOpMap['openaiResponses']['request']['payload'],
    });

    const init = fetchSpy.mock.calls[0]![1] as RequestInit;
    const headers = new Headers(init.headers);
    expect(headers.get('authorization')).toBe('Bearer at_kv');
    expect(headers.get('chatgpt-account-id')).toBe('acc');
    expect(headers.get('originator')).toBe(CHATGPT_ORIGINATOR);
    expect(headers.get('user-agent')).toBe(CHATGPT_USER_AGENT);
    expect(headers.get('version')).toBe(CHATGPT_CLI_VERSION);
    expect(headers.get('x-client-request-id')).toBe('req-123');
    expect(headers.get('x-codex-window-id')).toBe('thread-1:2');
    expect(headers.get('cf-connecting-ip')).toBeNull();
    expect(headers.get('forwarded')).toBeNull();
    expect(headers.get('openai-beta')).toBeNull();
    expect(headers.get('x-codex-beta-features')).toBeNull();
    expect(headers.get('x-real-ip')).toBeNull();

    const headerMeta = JSON.parse(headers.get('x-codex-turn-metadata') ?? 'null') as Record<string, unknown>;
    expect(headerMeta.installation_id).toBe('downstream-installation');
    expect(headerMeta.session_id).toBe('body-session');
    expect(headerMeta.window_id).toBe('thread-1:2');
    expect(headerMeta.request_kind).toBe('compaction');
    expect(headerMeta.thread_source).toBe('user');
    expect(headerMeta.tool_namespaces_info).toBeUndefined();

    const body = await readJsonRequest(init) as Record<string, unknown>;
    expect(body.prompt_cache_key).toBe('body-session');
    const bodyMeta = JSON.parse((body.client_metadata as Record<string, string>)['x-codex-turn-metadata']) as Record<string, unknown>;
    expect(bodyMeta.tool_namespaces_info).toEqual(toolNamespacesInfo);
  });

  test('performs strictly 1 DB read on hot path', async () => {
    const getByIdSpy = vi.spyOn(runtimeRepo.upstreams, 'getById');
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(sseResponse());

    const { response } = await runOp('openaiResponses', {
      model,
      action: 'generate',
      payload: { input: [], stream: true },
    });

    expect(response.response.ok).toBe(true);
    expect(getByIdSpy).toHaveBeenCalledTimes(1);
  });

  test('openaiResponses compact posts to /codex/responses/compact with JSON accept header and synthesizes SSE', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(compactJsonResponse());

    const { response, events } = await runOp('openaiResponses', {
      model,
      action: 'compact',
      headers: [['session-id', 'sess-compact']],
      payload: {
        input: [{ type: 'message', role: 'user', content: 'compact me' }],
        instructions: 'Keep concise',
      },
    });

    expect(response.response.ok).toBe(true);
    expect(events.at(-1)).toMatchObject({
      type: 'response.completed',
      response: {
        id: 'resp_x',
        object: 'response.compaction',
        output: [{ id: 'cmp_x', type: 'compaction', encrypted_content: 'FULL_BLOB' }],
      },
    });
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://chatgpt.com/backend-api/codex/responses/compact');
    const headers = new Headers(init.headers);
    expect(headers.get('accept')).toBe('application/json');
    expect(headers.get('session-id')).toBe('sess-compact');
    expect(await readJsonRequest(init)).toEqual({
      model: 'gpt-5.4',
      input: [{ type: 'message', role: 'user', content: 'compact me' }],
      instructions: 'Keep concise',
    });
  });

  test('429 persists ratelimited_until via detach and returns upstream 429', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(errorJson(429, { error: { type: 'usage_limit_reached', message: 'cap reached' } }, {
      'x-codex-primary-used-percent': '100',
      'x-codex-secondary-used-percent': '35',
      'x-codex-active-limit': 'premium',
      'x-codex-primary-reset-after-seconds': '3600',
      'x-codex-secondary-reset-after-seconds': '7200',
    }));

    const { response } = await runOp('openaiResponses', {
      model,
      action: 'generate',
      payload: { input: [], stream: true },
    });
    expect(response.response.ok).toBe(false);
    if (!response.response.ok && (response.response.error.kind === 'protocol' || response.response.error.kind === 'raw')) {
      expect(response.response.error.head.status).toBe(429);
    }
    const stored = readQuotaEntry();
    expect(stored?.premium.data.ratelimited_until).toBe(
      new Date(Date.parse(stored!.premium.data.observed_at) + 3600 * 1000).toISOString(),
    );
  });

  test('streams LazyText blobs end-to-end without calling fileStore.get across Standard and Lite models', async () => {
    const audioBytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x00, 0x01, 0x02, 0x03, 0xfe, 0xff]);
    const audioBase64 = encodeBase64(audioBytes);
    const audioSha = encodeHex(new Uint8Array(await crypto.subtle.digest('SHA-256', audioBytes)));
    const fileStore = new MemoryFileStore();
    await fileStore.put('blob-audio-1', audioBytes);
    const getSpy = vi.spyOn(fileStore, 'get');
    const getStreamSpy = vi.spyOn(fileStore, 'getStream');

    const lazyAudio = createLazyText([
      {
        kind: 'blob',
        blob: {
          fileKey: 'blob-audio-1',
          encoding: 'base64-binary',
          rawByteLength: audioBytes.byteLength,
          textByteLength: audioBase64.length,
          jsonEscapedByteLength: audioBase64.length,
          sha256: audioSha,
          textHash: 'audio-digest',
        },
      },
    ]);

    const lazyInput = [
      {
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: 'transcribe this audio' },
          { type: 'input_audio', input_audio: { data: lazyAudio, format: 'wav' } },
        ],
      },
    ] as unknown as CanonicalOpenAIResponsesInputItem<TextValue>[];

    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(sseResponse())
      .mockResolvedValueOnce(sseEventsResponse([
        {
          type: 'response.completed',
          response: {
            id: 'resp_lite_lazy',
            object: 'response',
            model: liteModel.id,
            status: 'completed',
            output: [],
            error: null,
            incomplete_details: null,
          },
        },
      ]));

    const std = await runOp('openaiResponses', {
      model,
      action: 'generate',
      headers: [['session-id', 'sess-lazy-std']],
      payload: { input: lazyInput, stream: true },
      fileStore,
    });
    expect(std.response.response.ok).toBe(true);
    expect(getSpy).toHaveBeenCalledTimes(0);
    // The mock fetch returns without consuming init.body, so blob streaming starts only when the body stream is read.
    expect(getStreamSpy).toHaveBeenCalledTimes(0);
    const stdWire = await readJsonRequest(fetchSpy.mock.calls[0]![1] as RequestInit) as Record<string, unknown>;
    expect(getSpy).toHaveBeenCalledTimes(0);
    expect(getStreamSpy).toHaveBeenCalledTimes(1);
    expect(stdWire.input).toEqual([
      {
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: 'transcribe this audio' },
          { type: 'input_audio', input_audio: { data: audioBase64, format: 'wav' } },
        ],
      },
    ]);

    getStreamSpy.mockClear();
    const lite = await runOp('openaiResponses', {
      model: liteModel,
      action: 'generate',
      payload: { input: lazyInput, instructions: 'Base rules', stream: true },
      fileStore,
    });
    expect(lite.response.response.ok).toBe(true);
    expect(getSpy).toHaveBeenCalledTimes(0);
    // The derived session id combines the stored digest, so no blob is read before the body is.
    expect(getStreamSpy).toHaveBeenCalledTimes(0);
    const liteWire = await readJsonRequest(fetchSpy.mock.calls[1]![1] as RequestInit) as { input: unknown[] };
    expect(getSpy).toHaveBeenCalledTimes(0);
    // The only read streams the outbound JSON request body.
    expect(getStreamSpy).toHaveBeenCalledTimes(1);
    // Lite prepends synthetic items for tools and instructions and keeps caller input items verbatim.
    expect(liteWire.input.at(-1)).toEqual({
      type: 'message',
      role: 'user',
      content: [
        { type: 'input_text', text: 'transcribe this audio' },
        { type: 'input_audio', input_audio: { data: audioBase64, format: 'wav' } },
      ],
    });
  });
});

describe('ChatGPT composed pipelines — alphaSearch & images', () => {
  test('alphaSearch posts to /codex/alpha/search, returns buffered JSON, and leaves model override unset', async () => {
    const rawResponse = JSON.stringify({ encrypted_output: null, output: 'Search result', results: [] });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(rawResponse, { status: 200, headers: { 'content-type': 'application/json' } }),
    );

    const { response } = await runOp('alphaSearch', {
      model: { ...model, upstreamModelId: 'different-catalog-id' },
      headers: [['x-codex-turn-metadata', '{"turn_id":"turn-search"}']],
      payload: { id: 'search-session', commands: { search_query: [{ q: 'Floway' }] } },
    });

    expect(response.response.ok).toBe(true);
    if (response.response.ok) {
      expect(response.response.value.head.status).toBe(200);
      expect(response.response.value.body).toEqual({
        kind: 'json',
        value: { encrypted_output: null, output: 'Search result', results: [] },
      });
    }

    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://chatgpt.com/backend-api/codex/alpha/search');
    const headers = new Headers(init.headers);
    expect(headers.get('authorization')).toBe('Bearer at_kv');
    expect(headers.get('chatgpt-account-id')).toBe('acc');
    expect(headers.get('x-codex-turn-metadata')).toBe('{"turn_id":"turn-search"}');
    expect(await readJsonRequest(init)).toMatchObject({
      id: 'search-session',
      model: 'gpt-5.4',
      commands: { search_query: [{ q: 'Floway' }] },
    });
  });

  test('openaiImagesGenerations honors allowed originator and turn id headers and falls back to defaults when absent', async () => {
    const imageJson = (): Response => new Response(JSON.stringify({
      created: 1,
      data: [{ b64_json: 'AAAA' }],
    }), { status: 200, headers: { 'content-type': 'application/json' } });

    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(imageJson())
      .mockResolvedValueOnce(imageJson());

    await runOp('openaiImagesGenerations', {
      model: imageModel,
      headers: [
        ['originator', 'chatgpt_cca'],
        ['x-codex-image-turn-id', 'img-turn-42'],
      ],
      payload: { prompt: 'orange circle' },
    });

    const [firstUrl, firstInit] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(firstUrl).toBe('https://chatgpt.com/backend-api/codex/images/generations');
    const firstHeaders = new Headers(firstInit.headers);
    expect(firstHeaders.get('originator')).toBe('chatgpt_cca');
    expect(firstHeaders.get('x-codex-image-turn-id')).toBe('img-turn-42');
    expect(await readJsonRequest(firstInit)).toEqual({
      prompt: 'orange circle',
      model: 'gpt-image-2',
    });

    await runOp('openaiImagesGenerations', {
      model: imageModel,
      payload: { prompt: 'blue square' },
    });
    const secondHeaders = new Headers((fetchSpy.mock.calls[1]![1] as RequestInit).headers);
    expect(secondHeaders.get('originator')).toBe(CHATGPT_ORIGINATOR);
    expect(secondHeaders.get('x-codex-image-turn-id')).toMatch(UUID_V7_RE);
  });

  test('openaiImagesEdits serializes uploads as JSON data URLs and posts to /codex/images/edits', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ created: 1, data: [{ b64_json: 'BBBB' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const { response } = await runOp('openaiImagesEdits', {
      model: imageModel,
      headers: [
        ['originator', 'chatgpt_cca'],
        ['x-codex-image-turn-id', 'edit-turn-7'],
      ],
      payload: {
        images: [{
          type: 'upload',
          file: {
            name: 'image.png',
            mediaType: 'image/png',
            bytes: new TextEncoder().encode('image'),
          },
        }],
        parameters: { prompt: 'make it blue' },
      },
    });

    expect(response.response.ok).toBe(true);
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://chatgpt.com/backend-api/codex/images/edits');
    const headers = new Headers(init.headers);
    expect(headers.get('originator')).toBe('chatgpt_cca');
    expect(headers.get('x-codex-image-turn-id')).toBe('edit-turn-7');
    expect(await readJsonRequest(init)).toEqual({
      prompt: 'make it blue',
      images: [{ image_url: 'data:image/png;base64,aW1hZ2U=' }],
      model: 'gpt-image-2',
    });
  });

  test('openaiImagesGenerations rejects refreshed Free plan before dispatching image call', async () => {
    seedAccount({ accessToken: null });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(errorJson(200, {
      access_token: 'at2',
      refresh_token: 'rt_v2',
      id_token: idToken('free'),
      expires_in: 600,
    }));

    const { response } = await runOp('openaiImagesGenerations', {
      model: imageModel,
      payload: { prompt: 'an orange circle' },
    });

    expect(response['outbound.http.dialStartedAt']).toBeUndefined();
    expect(response.response.ok).toBe(false);
    if (!response.response.ok) {
      expect(response.response.error.kind).toBe('protocol');
      if (response.response.error.kind === 'protocol') {
        expect(response.response.error.head.status).toBe(403);
      }
    }
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String(fetchSpy.mock.calls[0]![0])).toContain('/oauth/token');
  });

  test('openaiResponses WebSocket sends Codex beta/Lite headers, chains Lite turns without duplicating prefix items, and captures codex.rate_limits', async () => {
    let turn = 0;
    const ws = createTestEgressWebSocketService({
      onSend: (_body, socket) => {
        turn++;
        // Emit Codex control events (must be consumed, never forwarded to downstream).
        socket.pushText(JSON.stringify({
          type: 'codex.rate_limits',
          plan_type: 'plus',
          metered_limit_name: 'codex',
          rate_limits: { primary: { used_percent: 10 * turn, window_minutes: 300, reset_at: 1_780_621_200 } },
        }));
        socket.pushText(JSON.stringify({ type: 'codex.response.metadata', headers: { 'openai-model': 'future-lite-model' } }));
        socket.pushText(JSON.stringify({
          type: 'response.output_item.done',
          output_index: 0,
          item: {
            type: 'message',
            id: `msg_${turn}`,
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text: `Lite reply ${turn}`, annotations: [] }],
          },
        }));
        // Simulate Codex omitting closed output items from response.completed so
        // restore-responses-output must run BELOW manage-session.
        socket.pushText(JSON.stringify({
          type: 'response.completed',
          response: {
            id: `resp_lite_${turn}`,
            object: 'response',
            model: 'future-lite-model',
            status: 'completed',
            store: false,
            output: [],
            error: null,
            incomplete_details: null,
          },
        }));
      },
    });

    const tools = [{ type: 'function' as const, name: 'ping', parameters: { type: 'object', properties: {} } }];

    // Turn 1: Lite model on WS.
    const t1 = await runOp('openaiResponses', {
      model: liteModel,
      action: 'generate',
      egressWebSocket: ws.service,
      payload: {
        instructions: 'Lite system prompt',
        tools,
        input: [{ type: 'message', role: 'user', content: 'first' }],
      },
    });
    expect(t1.response.response.ok).toBe(true);
    expect(t1.events.some(e => (e as { type: string }).type === 'codex.rate_limits')).toBe(false);
    expect(t1.events.some(e => (e as { type: string }).type === 'codex.response.metadata')).toBe(false);
    expect(ws.dials).toHaveLength(1);
    expect(ws.dials[0]!.url).toBe('wss://chatgpt.com/backend-api/codex/responses');
    const hdrs = new Map(ws.dials[0]!.headers.map(([k, v]) => [k.toLowerCase(), v]));
    expect(hdrs.get('openai-beta')).toBe(CHATGPT_OPENAI_RESPONSES_WS_BETA_HEADER);
    expect(hdrs.get(CHATGPT_RESPONSES_LITE_HEADER)).toBe('true');
    expect(hdrs.get('authorization')).toBe('Bearer at_kv');
    expect(hdrs.get('chatgpt-account-id')).toBe('acc');
    expect(hdrs.has('content-type')).toBe(false);
    expect(ws.sentBodies[0]).toMatchObject({
      type: 'response.create',
      model: 'future-lite-model',
      store: false,
    });
    expect('stream' in ws.sentBodies[0]!).toBe(false);
    expect((ws.sentBodies[0]!.client_metadata as Record<string, unknown>)[CHATGPT_RESPONSES_LITE_CLIENT_METADATA_KEY]).toBe('true');
    expect((ws.sentBodies[0]!.input as { type: string }[]).map(i => i.type)).toEqual(['additional_tools', 'message', 'message']);
    expect(readQuotaEntry()?.codex.data.primary_used_percent).toBe(10);

    // Turn 2: reuses open WS via L1, sending ONLY the new user message without re-inserting Lite prefix items.
    const t2 = await runOp('openaiResponses', {
      model: liteModel,
      action: 'generate',
      egressWebSocket: ws.service,
      payload: {
        instructions: 'Lite system prompt',
        tools,
        input: [
          { type: 'message', role: 'user', content: 'first' },
          { type: 'message', role: 'assistant', content: 'Lite reply 1' },
          { type: 'message', role: 'user', content: 'second' },
        ],
      },
    });
    expect(t2.response.response.ok).toBe(true);
    expect(ws.dials).toHaveLength(1);
    expect(ws.sentBodies[1]!.previous_response_id).toBe('resp_lite_1');
    expect(ws.sentBodies[1]!.input).toEqual([{ type: 'message', role: 'user', content: 'second' }]);
    expect(readQuotaEntry()?.codex.data.primary_used_percent).toBe(20);
  });

  test('openaiResponses WebSocket refreshes OAuth token on 401 handshake rejection and falls back to HTTP when exceeding max message bytes', async () => {
    seedAccount({
      accessToken: { token: 'at_stale', expiresAt: farFutureMs, refreshedAt: 'old' },
    });

    // 1. 401 on WS handshake triggers chatgptAuthenticateRequestStage token refresh and retries WS.
    let dialAttempt = 0;
    const ws401 = createTestEgressWebSocketService({
      onDial: () => {
        dialAttempt++;
        if (dialAttempt === 1) {
          throw new WebSocketUpgradeRejectedError({
            status: 401,
            statusText: 'Unauthorized',
            headers: [['content-type', 'application/json']],
            body: new TextEncoder().encode('{"error":{"message":"expired"}}'),
          });
        }
      },
      onSend: (_body, socket) => {
        socket.pushText(JSON.stringify({
          type: 'response.completed',
          response: {
            id: 'resp_after_refresh',
            object: 'response',
            model: 'gpt-5.4',
            status: 'completed',
            store: false,
            output: [],
            error: null,
            incomplete_details: null,
          },
        }));
      },
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(errorJson(200, {
      access_token: 'at_fresh',
      refresh_token: 'rt_v2',
      id_token: idToken('plus'),
      expires_in: 600,
    }));

    const refreshed = await runOp('openaiResponses', {
      model,
      action: 'generate',
      egressWebSocket: ws401.service,
      payload: { input: [{ type: 'message', role: 'user', content: 'hi' }] },
    });
    expect(refreshed.response.response.ok).toBe(true);
    expect(ws401.dials).toHaveLength(2);
    expect(ws401.dials[0]!.headers.find(([k]) => k.toLowerCase() === 'authorization')?.[1]).toBe('Bearer at_stale');
    expect(ws401.dials[1]!.headers.find(([k]) => k.toLowerCase() === 'authorization')?.[1]).toBe('Bearer at_fresh');
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // 2. Server-advertised x-codex-websocket-max-message-bytes cap falls back cleanly to HTTP.
    const wsCap = createTestEgressWebSocketService({
      responseHeaders: [['x-codex-websocket-max-message-bytes', '32']],
      onSend: () => { throw new Error('oversized payload must not be sent on WS'); },
    });
    fetchSpy.mockResolvedValueOnce(sseResponse());
    const fallback = await runOp('openaiResponses', {
      model,
      action: 'generate',
      egressWebSocket: wsCap.service,
      payload: { input: [{ type: 'message', role: 'user', content: 'payload exceeding 32 byte limit' }] },
    });
    expect(fallback.response.response.ok).toBe(true);
    expect(wsCap.sentBodies).toHaveLength(0);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(String(fetchSpy.mock.calls[1]![0])).toBe('https://chatgpt.com/backend-api/codex/responses');
  });
});
