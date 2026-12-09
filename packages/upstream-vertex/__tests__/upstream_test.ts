import { describe, expect, test } from 'vitest';

import {
  recordingFetcher,
  serviceAccountKeyPair,
  userCredentials,
  vertexRecord,
  vertexRuntimeRepo,
} from './fixtures.ts';
import { projectVertexModels, vertexUpstreamPlugin, type VertexUpstreamState } from '../src/index.ts';
import { vertexPipelines } from '../src/pipelines/index.ts';
import { vertexAuthenticateRequestStage } from '../src/pipelines/stages/authenticate-request.ts';
import { HTTP_TRANSPORT_FAILURE, HttpTransportError, type Fetcher } from '@floway-dev/http';
import {
  defineSpace,
  err,
  getHeader,
  isSecret,
  required,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import type { GeminiGenerateContentPayload } from '@floway-dev/protocols/gemini-generate-content';
import {
  jsonResponse,
  runPipeline,
  runStepStageContract,
  sseResponse,
  stubUpstreamServices,
} from '@floway-dev/test-utils';
import {
  hasFlag,
  toUpstreamSnapshot,
  UPSTREAM_OPEN_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  upstreamOpSpace,
  upstreamOk,
  type HttpCapture,
  type HttpCaptureRequest,
  type UpstreamModel,
  type UpstreamModelConfig,
  type UpstreamServices,
} from '@floway-dev/upstream';

const MODELS: UpstreamModelConfig[] = [
  { kind: 'chat', upstreamModelId: 'gemini-2.5-pro', endpoints: { geminiGenerateContent: {}, openaiChatCompletions: {} } },
  { kind: 'chat', upstreamModelId: 'claude-sonnet-4-5@20250929', publicModelId: 'claude-sonnet-4-5', endpoints: { anthropicMessages: {} } },
  { kind: 'chat', upstreamModelId: 'anthropic/claude-haiku-4-5@20251001', endpoints: { anthropicMessages: {} } },
  { kind: 'chat', upstreamModelId: 'meta/llama-4-maverick-17b-128e-instruct-maas', endpoints: { openaiChatCompletions: {} } },
];

const GEMINI_BODY: GeminiGenerateContentPayload = {
  contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
  systemInstruction: { parts: [{ text: 'be brief' }] },
  generationConfig: { maxOutputTokens: 64 },
  safetySettings: [{ category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_NONE' }],
};

const setup = (options: {
  location?: string;
  projectId?: string;
  credentials?: string;
  initialState?: unknown;
  version?: number;
} = {}) => {
  const record = vertexRecord(
    {
      projectId: options.projectId ?? 'my-project',
      location: options.location ?? 'global',
      credentials: options.credentials ?? userCredentials(),
    },
    undefined,
    options.initialState ?? null,
    options.version ?? 1,
  );
  const runtimeRepo = vertexRuntimeRepo(record);
  const models = projectVertexModels(record, MODELS);
  const model = (upstreamModelId: string): UpstreamModel =>
    models.find(candidate => candidate.upstreamModelId === upstreamModelId)!;
  const snapshot = (version = record.version) => toUpstreamSnapshot({ ...record, version });
  const services = (fetcher: Fetcher, capture?: HttpCapture): UpstreamServices => stubUpstreamServices({
    http: {
      fetcher: () => fetcher,
      ...(capture === undefined ? {} : { capture }),
    },
    repo: runtimeRepo.repo,
  });

  return { record, runtimeRepo, models, model, snapshot, services };
};

class NonFailoverConfigError extends Error {
  override readonly name = 'ProxyDialError';
  readonly stage = 'config';
  readonly [HTTP_TRANSPORT_FAILURE] = false;
}

describe('vertexUpstreamPlugin', () => {
  test('projects manual models and exposes plugin metadata and no-op scheduled task', async () => {
    const { record, runtimeRepo } = setup();
    expect(vertexUpstreamPlugin.kind).toBe('vertex');
    expect(vertexUpstreamPlugin.defaultFlags['strip-billing-attribution']).toBe(true);

    const models = await vertexUpstreamPlugin.getModels(record, {
      fetcher: () => Promise.reject(new Error('no network')),
      repo: runtimeRepo.repo,
      manualModels: MODELS,
    });
    expect(models.map(item => [item.id, item.upstreamModelId, Object.keys(item.endpoints)])).toEqual([
      ['gemini-2.5-pro', 'gemini-2.5-pro', ['geminiGenerateContent', 'openaiChatCompletions']],
      ['claude-sonnet-4-5', 'claude-sonnet-4-5@20250929', ['anthropicMessages']],
      ['anthropic/claude-haiku-4-5@20251001', 'anthropic/claude-haiku-4-5@20251001', ['anthropicMessages']],
      ['meta/llama-4-maverick-17b-128e-instruct-maas', 'meta/llama-4-maverick-17b-128e-instruct-maas', ['openaiChatCompletions']],
    ]);
    expect(models.every(item => item.kind === 'chat' && hasFlag(item, 'strip-billing-attribution'))).toBe(true);
    expect(models.every(item => item.opaqueBlobCompatibilityScope.bindToUpstream === true)).toBe(true);

    await expect(vertexUpstreamPlugin.runScheduledTask?.(record, {
      fetcher: () => Promise.reject(new Error('no network')),
      repo: runtimeRepo.repo,
    })).resolves.toBeUndefined();
  });

  test('geminiGenerateContent streams SSE events with minted bearer and quota project', async () => {
    const { model, snapshot, services } = setup();
    const { fetcher, api, token } = recordingFetcher(() => sseResponse(
      'data: {"candidates":[{"index":0,"content":{"role":"model","parts":[{"text":"hello"}]},"finishReason":"STOP"}]}\n\n',
    ));

    const texts: string[] = [];
    const { response } = await runPipeline(
      vertexPipelines.geminiGenerateContent,
      { upstream: snapshot(), model: model('gemini-2.5-pro'), payload: GEMINI_BODY },
      services(fetcher),
      {
        onResponse: async (res, host) => {
          expect(res.response.ok).toBe(true);
          if (!res.response.ok) return;
          for await (const item of host.open(res.response.value.value)) {
            expect(item.ok).toBe(true);
            if (item.ok && 'candidates' in item.value) {
              const part = item.value.candidates?.[0]?.content?.parts?.[0];
              if (part && 'text' in part && part.text !== undefined) texts.push(part.text);
            }
          }
        },
      },
    );

    expect(typeof response['http.dialStartedAt']).toBe('number');
    expect(texts).toEqual(['hello']);
    expect(token).toHaveLength(1);
    expect(api[0]!.url).toBe('https://aiplatform.googleapis.com/v1/projects/my-project/locations/global/publishers/google/models/gemini-2.5-pro:streamGenerateContent?alt=sse');
    expect(api[0]!.headers.get('authorization')).toBe('Bearer ya29.token-1');
    expect(api[0]!.headers.get('x-goog-user-project')).toBe('quota-project');
    expect(JSON.parse(api[0]!.body)).toEqual(GEMINI_BODY);
  });

  test('regional and multi-region locations select their own hosts', async () => {
    for (const [location, host] of [
      ['us-east5', 'us-east5-aiplatform.googleapis.com'],
      ['eu', 'aiplatform.eu.rep.googleapis.com'],
      ['us', 'aiplatform.us.rep.googleapis.com'],
    ] as const) {
      const { model, snapshot, services } = setup({ location });
      const { fetcher, api } = recordingFetcher(() => sseResponse(
        'data: {"candidates":[{"index":0,"content":{"role":"model","parts":[{"text":"ok"}]},"finishReason":"STOP"}]}\n\n',
      ));

      await runPipeline(
        vertexPipelines.geminiGenerateContent,
        { upstream: snapshot(), model: model('gemini-2.5-pro'), payload: GEMINI_BODY },
        services(fetcher),
        {
          onResponse: async (res, scope) => {
            if (res.response.ok) scope.discard(res.response.value.value);
          },
        },
      );
      expect(api[0]!.url).toBe(`https://${host}/v1/projects/my-project/locations/${location}/publishers/google/models/gemini-2.5-pro:streamGenerateContent?alt=sse`);
    }
  });

  test('geminiGenerateContentCountTokens sends only the 4 Vertex counted fields and returns scalar JSON', async () => {
    const { model, snapshot, services } = setup();
    const { fetcher, api } = recordingFetcher(() => jsonResponse({ totalTokens: 7 }));

    const { response } = await runPipeline(
      vertexPipelines.geminiGenerateContentCountTokens,
      { upstream: snapshot(), model: model('gemini-2.5-pro'), payload: GEMINI_BODY },
      services(fetcher),
    );

    expect(response.response.ok).toBe(true);
    if (response.response.ok) {
      expect(response.response.value.head.status).toBe(200);
      expect(response.response.value.value).toEqual({ totalTokens: 7 });
    }
    expect(api[0]!.url).toBe('https://aiplatform.googleapis.com/v1/projects/my-project/locations/global/publishers/google/models/gemini-2.5-pro:countTokens');
    expect(JSON.parse(api[0]!.body)).toEqual({
      contents: GEMINI_BODY.contents,
      systemInstruction: GEMINI_BODY.systemInstruction,
      generationConfig: GEMINI_BODY.generationConfig,
    });
  });

  test('anthropicMessages sends model in path, forwards anthropic-beta, omits model from wire body, and streams events', async () => {
    const { model, snapshot, services } = setup();
    const { fetcher, api } = recordingFetcher(() => sseResponse(
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ));

    const payloadWithExtraModel: AnthropicMessagesPayload & { anthropic_version: string; model: string } = {
      max_tokens: 32,
      messages: [{ role: 'user', content: 'hi' }],
      anthropic_version: '2023-06-01',
      model: 'leaked',
    };

    const eventTypes: string[] = [];
    await runPipeline(
      vertexPipelines.anthropicMessages,
      {
        upstream: snapshot(),
        model: model('claude-sonnet-4-5@20250929'),
        payload: payloadWithExtraModel,
        anthropicBeta: ['context-1m-2025-08-07'],
      },
      services(fetcher),
      {
        onResponse: async (res, host) => {
          expect(res.response.ok).toBe(true);
          if (!res.response.ok) return;
          for await (const item of host.open(res.response.value.value)) {
            expect(item.ok).toBe(true);
            if (item.ok) eventTypes.push(item.value.type);
          }
        },
      },
    );

    expect(eventTypes).toEqual(['message_stop']);
    expect(api[0]!.url).toBe('https://aiplatform.googleapis.com/v1/projects/my-project/locations/global/publishers/anthropic/models/claude-sonnet-4-5@20250929:streamRawPredict');
    expect(api[0]!.headers.get('anthropic-beta')).toBe('context-1m-2025-08-07');
    expect(JSON.parse(api[0]!.body)).toEqual({
      anthropic_version: 'vertex-2023-10-16',
      max_tokens: 32,
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
    });
  });

  test('anthropicMessagesCountTokens targets fixed count-tokens resource with stripped publisher model in body', async () => {
    const { model, snapshot, services } = setup();
    const { fetcher, api } = recordingFetcher(() => jsonResponse({ input_tokens: 3 }));

    const { response } = await runPipeline(
      vertexPipelines.anthropicMessagesCountTokens,
      {
        upstream: snapshot(),
        model: model('anthropic/claude-haiku-4-5@20251001'),
        payload: { max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] },
        anthropicBeta: ['context-1m-2025-08-07', 'interleaved-thinking-2025-05-14'],
      },
      services(fetcher),
    );

    expect(response.response.ok).toBe(true);
    if (response.response.ok) {
      expect(response.response.value.head.status).toBe(200);
      expect(response.response.value.value).toEqual({ input_tokens: 3 });
    }
    expect(api[0]!.url).toBe('https://aiplatform.googleapis.com/v1/projects/my-project/locations/global/publishers/anthropic/models/count-tokens:rawPredict');
    expect(api[0]!.headers.get('anthropic-beta')).toBe('context-1m-2025-08-07,interleaved-thinking-2025-05-14');
    expect(JSON.parse(api[0]!.body)).toEqual({
      anthropic_version: 'vertex-2023-10-16',
      max_tokens: 1,
      messages: [{ role: 'user', content: 'hi' }],
      model: 'claude-haiku-4-5@20251001',
    });
  });

  test('non-anthropic publisher fails pre-network on Anthropic ops with zero OAuth or API calls', async () => {
    const { model, snapshot, services, runtimeRepo } = setup();
    const { fetcher, api, token } = recordingFetcher();

    await expect(runPipeline(
      vertexPipelines.anthropicMessages,
      {
        upstream: snapshot(),
        model: model('meta/llama-4-maverick-17b-128e-instruct-maas'),
        payload: { max_tokens: 1, messages: [] },
        anthropicBeta: [],
      },
      services(fetcher),
    )).rejects.toThrow();

    await expect(runPipeline(
      vertexPipelines.anthropicMessagesCountTokens,
      {
        upstream: snapshot(),
        model: model('meta/llama-4-maverick-17b-128e-instruct-maas'),
        payload: { max_tokens: 1, messages: [] },
        anthropicBeta: [],
      },
      services(fetcher),
    )).rejects.toThrow();

    expect(runtimeRepo.getByIdCount()).toBe(0);
    expect(token).toHaveLength(0);
    expect(api).toHaveLength(0);
  });

  test('openaiChatCompletions prefixes bare ids with google/, preserves explicit publishers, and streams chunks', async () => {
    const { model, snapshot, services } = setup();
    const { fetcher, api } = recordingFetcher(() => sseResponse(
      'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"google/gemini-2.5-pro","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n'
      + 'data: [DONE]\n\n',
    ));

    const deltas: string[] = [];
    for (const modelId of ['gemini-2.5-pro', 'meta/llama-4-maverick-17b-128e-instruct-maas'] as const) {
      await runPipeline(
        vertexPipelines.openaiChatCompletions,
        {
          upstream: snapshot(),
          model: model(modelId),
          payload: { messages: [{ role: 'user', content: 'hi' }] },
        },
        services(fetcher),
        {
          onResponse: async (res, host) => {
            expect(res.response.ok).toBe(true);
            if (!res.response.ok) return;
            for await (const item of host.open(res.response.value.value)) {
              expect(item.ok).toBe(true);
              if (item.ok && 'choices' in item.value && item.value.choices[0]?.delta.content) {
                deltas.push(item.value.choices[0].delta.content);
              }
            }
          },
        },
      );
    }

    expect(deltas).toEqual(['ok', 'ok']);
    expect(api.map(request => request.url)).toEqual([
      'https://aiplatform.googleapis.com/v1/projects/my-project/locations/global/endpoints/openapi/chat/completions',
      'https://aiplatform.googleapis.com/v1/projects/my-project/locations/global/endpoints/openapi/chat/completions',
    ]);
    expect(api.map(request => JSON.parse(request.body) as Record<string, unknown>)).toEqual([
      { messages: [{ role: 'user', content: 'hi' }], stream: true, model: 'google/gemini-2.5-pro' },
      { messages: [{ role: 'user', content: 'hi' }], stream: true, model: 'meta/llama-4-maverick-17b-128e-instruct-maas' },
    ]);
  });

  test('closed-header dispatch drops arbitrary client headers while preserving auth and quota headers', async () => {
    const { model, snapshot, services } = setup();
    const { fetcher, api } = recordingFetcher(() => jsonResponse({ totalTokens: 5 }));

    const dispatchSpace = upstreamOpSpace('geminiGenerateContentCountTokens');
    const dispatchBranch = dispatchSpace.stage.branch({
      name: 'test:open-dispatch',
      request: UPSTREAM_OPEN_REQUEST,
      to: {
        vertex: {},
      },
      execute: async (req, scope) => await scope.to.vertex(req),
    });
    const hostPipeline = dispatchSpace.compose('test:host-dispatch', {
      request: UPSTREAM_OPEN_REQUEST,
      response: UPSTREAM_PIPELINE_RESPONSE,
      stages: [dispatchBranch.to({ vertex: vertexUpstreamPlugin.pipelines.geminiGenerateContentCountTokens! })],
    });

    const inboundHeaders: HttpHeaders = [
      ['x-client-leak', 'must-not-forward'],
      ['authorization', 'Bearer client-spoof'],
      ['x-goog-user-project', 'spoof-project'],
    ];

    const { response } = await runPipeline(
      hostPipeline,
      {
        upstream: snapshot(),
        model: model('gemini-2.5-pro'),
        payload: GEMINI_BODY,
        'http.headers': inboundHeaders,
      },
      services(fetcher),
    );

    expect(response.response.ok).toBe(true);
    expect(api[0]!.headers.get('x-client-leak')).toBeNull();
    expect(api[0]!.headers.get('authorization')).toBe('Bearer ya29.token-1');
    expect(api[0]!.headers.get('x-goog-user-project')).toBe('quota-project');
  });

  test('authorized_user without quota_project_id bills to config.projectId and service_account omits x-goog-user-project', async () => {
    const userSetup = setup({
      projectId: 'configured-project',
      credentials: userCredentials({ quota_project_id: undefined }),
    });
    const userNet = recordingFetcher(() => jsonResponse({ totalTokens: 1 }));
    await runPipeline(
      vertexPipelines.geminiGenerateContentCountTokens,
      { upstream: userSetup.snapshot(), model: userSetup.model('gemini-2.5-pro'), payload: GEMINI_BODY },
      userSetup.services(userNet.fetcher),
    );
    expect(userNet.api[0]!.headers.get('x-goog-user-project')).toBe('configured-project');

    const { credentials: saCreds } = await serviceAccountKeyPair();
    const saSetup = setup({ projectId: 'sa-project', credentials: saCreds });
    const saNet = recordingFetcher(() => jsonResponse({ totalTokens: 1 }));
    await runPipeline(
      vertexPipelines.geminiGenerateContentCountTokens,
      { upstream: saSetup.snapshot(), model: saSetup.model('gemini-2.5-pro'), payload: GEMINI_BODY },
      saSetup.services(saNet.fetcher),
    );
    expect(saNet.api[0]!.headers.get('x-goog-user-project')).toBeNull();
    expect(saNet.api[0]!.headers.get('authorization')).toBe('Bearer ya29.token-1');
  });

  test('L1 cache reuses token within (id, version), persists to L2, and misses when version increments', async () => {
    const { model, snapshot, services, runtimeRepo } = setup();
    const { fetcher, api, token } = recordingFetcher(() => jsonResponse({ totalTokens: 4 }));

    await runPipeline(
      vertexPipelines.geminiGenerateContentCountTokens,
      { upstream: snapshot(1), model: model('gemini-2.5-pro'), payload: GEMINI_BODY },
      services(fetcher),
    );
    await runPipeline(
      vertexPipelines.geminiGenerateContentCountTokens,
      { upstream: snapshot(1), model: model('gemini-2.5-pro'), payload: GEMINI_BODY },
      services(fetcher),
    );

    expect(token).toHaveLength(1);
    expect(runtimeRepo.getByIdCount()).toBe(1);
    expect((runtimeRepo.getState() as VertexUpstreamState).accessToken?.token).toBe('ya29.token-1');
    expect(api.map(request => request.headers.get('authorization'))).toEqual([
      'Bearer ya29.token-1',
      'Bearer ya29.token-1',
    ]);

    runtimeRepo.setVersion(2, null);
    await runPipeline(
      vertexPipelines.geminiGenerateContentCountTokens,
      { upstream: snapshot(2), model: model('gemini-2.5-pro'), payload: GEMINI_BODY },
      services(fetcher),
    );

    expect(token).toHaveLength(2);
    expect(runtimeRepo.getByIdCount()).toBe(2);
    expect((runtimeRepo.getState() as VertexUpstreamState).accessToken?.token).toBe('ya29.token-2');
    expect(api[2]!.headers.get('authorization')).toBe('Bearer ya29.token-2');
  });

  test('401 on a cached token cancels attempt 1, CAS-invalidates, force-refreshes, and retries once', async () => {
    const staleState: VertexUpstreamState = {
      accessToken: { token: 'ya29.stale-persisted', expiresAt: Date.now() + 3_600_000 },
    };
    const { model, snapshot, services, runtimeRepo } = setup({ initialState: staleState });
    const { fetcher, api, token } = recordingFetcher(request => (
      request.headers.get('authorization') === 'Bearer ya29.stale-persisted'
        ? new Response('{"error":{"code":401}}', { status: 401 })
        : jsonResponse({ totalTokens: 7 })
    ));

    const { response } = await runPipeline(
      vertexPipelines.geminiGenerateContentCountTokens,
      { upstream: snapshot(), model: model('gemini-2.5-pro'), payload: GEMINI_BODY },
      services(fetcher),
    );

    expect(response.response.ok).toBe(true);
    if (response.response.ok) {
      expect(response.response.value.head.status).toBe(200);
      expect(response.response.value.value).toEqual({ totalTokens: 7 });
    }
    expect(token).toHaveLength(1);
    expect(api.map(request => request.headers.get('authorization'))).toEqual([
      'Bearer ya29.stale-persisted',
      'Bearer ya29.token-1',
    ]);
    expect((runtimeRepo.getState() as VertexUpstreamState).accessToken?.token).toBe('ya29.token-1');
  });

  test('vertex:authenticate-request cancels attempt 1 child scope before invoking attempt 2', async () => {
    expect(vertexAuthenticateRequestStage.name).toBe('vertex:authenticate-request');
    const staleState: VertexUpstreamState = {
      accessToken: { token: 'ya29.cached-old', expiresAt: Date.now() + 3_600_000 },
    };
    const { snapshot, services } = setup({ initialState: staleState });
    const { fetcher, token } = recordingFetcher();
    const childSignals: AbortSignal[] = [];

    const space = defineSpace<
      { upstream: ReturnType<typeof snapshot>; 'http.headers': HttpHeaders },
      { response: ReturnType<typeof upstreamOk<Record<string, unknown>>> | ReturnType<typeof err<{ readonly kind: 'http'; readonly head: { readonly status: number; readonly headers: HttpHeaders }; readonly body: Uint8Array }>>; 'http.dialStartedAt': number },
      UpstreamServices
    >();

    const { response } = await runStepStageContract({
      space,
      stage: vertexAuthenticateRequestStage,
      requestSpec: { upstream: required, 'http.headers': required },
      responseSpec: { response: required, 'http.dialStartedAt': required },
      childRequestSpec: { upstream: required, 'http.headers': required },
      childResponseSpec: { response: required, 'http.dialStartedAt': required },
      allowShortCircuit: true,
      request: {
        upstream: snapshot(),
        'http.headers': [['content-type', 'application/json']],
      },
      services: services(fetcher),
      next: async (_childReq, childScope) => {
        childSignals.push(childScope.signal);
        if (childSignals.length === 1) {
          return {
            response: err({
              kind: 'http',
              head: { status: 401, headers: [] },
              body: new TextEncoder().encode('unauthorized'),
            }),
            'http.dialStartedAt': 10,
          };
        }
        // Attempt 1's child scope must already be cancelled via scope.cancel(firstCall).
        expect(childSignals[0]!.aborted).toBe(true);
        return {
          response: upstreamOk({ status: 200, headers: [] }, { ok: true }),
          'http.dialStartedAt': 20,
        };
      },
    });

    expect(childSignals).toHaveLength(2);
    expect(token).toHaveLength(1);
    expect(response.response.ok).toBe(true);
    expect(response['http.dialStartedAt']).toBe(20);
  });

  test('401 on a freshly minted token invalidates without retrying, and a 2nd 401 on retry does not retry again', async () => {
    const { model, snapshot, services, runtimeRepo } = setup();
    const { fetcher, api, token } = recordingFetcher(() => new Response('{"error":{"code":401}}', { status: 401 }));

    const first = await runPipeline(
      vertexPipelines.geminiGenerateContent,
      { upstream: snapshot(), model: model('gemini-2.5-pro'), payload: GEMINI_BODY },
      services(fetcher),
    );
    expect(first.response.response.ok).toBe(false);
    if (!first.response.response.ok && first.response.response.error.kind === 'http') {
      expect(first.response.response.error.head.status).toBe(401);
    }
    expect(token).toHaveLength(1);
    expect(api).toHaveLength(1);
    expect((runtimeRepo.getState() as VertexUpstreamState).accessToken).toBeNull();

    await runPipeline(
      vertexPipelines.geminiGenerateContent,
      { upstream: snapshot(), model: model('gemini-2.5-pro'), payload: GEMINI_BODY },
      services(fetcher),
    );
    expect(token).toHaveLength(2);
    expect(api.map(request => request.headers.get('authorization'))).toEqual([
      'Bearer ya29.token-1',
      'Bearer ya29.token-2',
    ]);

    // Stale cached token -> 401 -> retry with newly minted token -> also 401 -> stops after 1 retry and invalidates retry token.
    const doubleReject = setup({
      initialState: { accessToken: { token: 'ya29.stale-double', expiresAt: Date.now() + 3_600_000 } },
    });
    const doubleNet = recordingFetcher(() => new Response('{"error":"still-401"}', { status: 401 }));
    const res = await runPipeline(
      vertexPipelines.geminiGenerateContentCountTokens,
      { upstream: doubleReject.snapshot(), model: doubleReject.model('gemini-2.5-pro'), payload: GEMINI_BODY },
      doubleReject.services(doubleNet.fetcher),
    );
    expect(res.response.response.ok).toBe(false);
    if (!res.response.response.ok && res.response.response.error.kind === 'http') {
      expect(res.response.response.error.head.status).toBe(401);
      expect(new TextDecoder().decode(res.response.response.error.body)).toBe('{"error":"still-401"}');
    }
    expect(doubleNet.token).toHaveLength(1);
    expect(doubleNet.api).toHaveLength(2);
    expect((doubleReject.runtimeRepo.getState() as VertexUpstreamState).accessToken).toBeNull();
  });

  test('OAuth HTTP non-2xx error returns failover-eligible http UpstreamError with raw bytes and never enters capture', async () => {
    const { model, snapshot, services } = setup();
    const rawOAuthError = JSON.stringify({
      error: 'invalid_grant',
      error_description: 'Token has been expired or revoked.',
    });
    const captured: HttpCaptureRequest[] = [];
    const capture: HttpCapture = req => {
      captured.push(req);
      return {
        recordResponse: () => {},
        recordChunk: () => {},
        finish: () => {},
        cancel: () => {},
        fail: () => {},
      };
    };

    const { fetcher, api, token } = recordingFetcher(
      () => jsonResponse({ totalTokens: 7 }),
      () => new Response(rawOAuthError, {
        status: 403,
        headers: { 'content-type': 'application/json', 'x-google-trace': 'sts-trace-42' },
      }),
    );

    const { response } = await runPipeline(
      vertexPipelines.geminiGenerateContentCountTokens,
      { upstream: snapshot(), model: model('gemini-2.5-pro'), payload: GEMINI_BODY },
      services(fetcher, capture),
    );

    expect(token).toHaveLength(1);
    expect(api).toHaveLength(0);
    expect(captured).toHaveLength(0);
    expect(typeof response['http.dialStartedAt']).toBe('number');
    expect(response.response.ok).toBe(false);
    if (!response.response.ok) {
      expect(response.response.error.kind).toBe('http');
      if (response.response.error.kind === 'http') {
        expect(response.response.error.head.status).toBe(403);
        expect(getHeader(response.response.error.head.headers, 'x-google-trace')).toBe('sts-trace-42');
        expect(new TextDecoder().decode(response.response.error.body)).toBe(rawOAuthError);
      }
    }
  });

  test('OAuth failover transport errors return transport UpstreamError while abort, config error, and bad JSON rethrow', async () => {
    const transportErr = new HttpTransportError(new Error('tcp dial refused'));
    const transportSetup = setup();
    const transportRes = await runPipeline(
      vertexPipelines.geminiGenerateContentCountTokens,
      { upstream: transportSetup.snapshot(), model: transportSetup.model('gemini-2.5-pro'), payload: GEMINI_BODY },
      transportSetup.services(async () => { throw transportErr; }),
    );
    expect(typeof transportRes.response['http.dialStartedAt']).toBe('number');
    expect(transportRes.response.response.ok).toBe(false);
    if (!transportRes.response.response.ok) {
      expect(transportRes.response.response.error).toEqual({ kind: 'transport', error: transportErr });
    }

    const configSetup = setup();
    const configErr = new NonFailoverConfigError('invalid proxy config');
    await expect(runPipeline(
      vertexPipelines.geminiGenerateContentCountTokens,
      { upstream: configSetup.snapshot(), model: configSetup.model('gemini-2.5-pro'), payload: GEMINI_BODY },
      configSetup.services(async () => { throw configErr; }),
    )).rejects.toBe(configErr);

    const abortSetup = setup();
    const controller = new AbortController();
    const abortReason = new DOMException('client cancelled', 'AbortError');
    controller.abort(abortReason);
    await expect(runPipeline(
      vertexPipelines.geminiGenerateContentCountTokens,
      { upstream: abortSetup.snapshot(), model: abortSetup.model('gemini-2.5-pro'), payload: GEMINI_BODY },
      abortSetup.services(async () => jsonResponse({ totalTokens: 1 })),
      { signal: controller.signal },
    )).rejects.toBe(abortReason);

    const badJsonSetup = setup();
    const { fetcher: badJsonFetcher } = recordingFetcher(
      () => jsonResponse({ totalTokens: 1 }),
      () => new Response('<html>broken oauth</html>', { status: 200 }),
    );
    await expect(runPipeline(
      vertexPipelines.geminiGenerateContentCountTokens,
      { upstream: badJsonSetup.snapshot(), model: badJsonSetup.model('gemini-2.5-pro'), payload: GEMINI_BODY },
      badJsonSetup.services(badJsonFetcher),
    )).rejects.toThrow('<html>broken oauth</html>');
  });

  test('http.capture receives sealed Secret authorization headers and never captures Google OAuth exchanges', async () => {
    const { model, snapshot, services } = setup();
    const capturedRequests: HttpCaptureRequest[] = [];
    const capture: HttpCapture = req => {
      capturedRequests.push(req);
      return {
        recordResponse: () => {},
        recordChunk: () => {},
        finish: () => {},
        cancel: () => {},
        fail: () => {},
      };
    };

    const { fetcher, token, api } = recordingFetcher(() => jsonResponse({ totalTokens: 12 }));
    const { response } = await runPipeline(
      vertexPipelines.geminiGenerateContentCountTokens,
      { upstream: snapshot(), model: model('gemini-2.5-pro'), payload: GEMINI_BODY },
      services(fetcher, capture),
    );

    expect(response.response.ok).toBe(true);
    expect(token).toHaveLength(1);
    expect(api).toHaveLength(1);

    // Only the Vertex inference request is captured; Google OAuth is excluded.
    expect(capturedRequests).toHaveLength(1);
    const captured = capturedRequests[0]!;
    expect(captured.url).toContain('aiplatform.googleapis.com');
    expect(captured.url).not.toContain('oauth2.googleapis.com');

    const authEntry = captured.headers.find(([name]) => name.toLowerCase() === 'authorization');
    expect(authEntry).toBeDefined();
    expect(isSecret(authEntry![1])).toBe(true);
    expect(() => getHeader(captured.headers, 'authorization')).toThrow(TypeError);
    expect(getHeader(captured.headers, 'x-goog-user-project')).toBe('quota-project');
    expect(getHeader(captured.headers, 'content-type')).toBe('application/json');

    // Wire fetcher still receives the unwrapped bearer token.
    expect(api[0]!.headers.get('authorization')).toBe('Bearer ya29.token-1');
  });

  test('mid-flight caller abort rejects immediately without aborting a concurrent caller sharing the OAuth flight', async () => {
    const { model, snapshot, services } = setup();
    let releaseOAuth!: () => void;
    const oauthGate = new Promise<void>(resolve => { releaseOAuth = resolve; });
    let oauthStarted!: () => void;
    const oauthStartedPromise = new Promise<void>(resolve => { oauthStarted = resolve; });

    const { fetcher, token, api } = recordingFetcher(
      () => jsonResponse({ totalTokens: 9 }),
      async () => {
        oauthStarted();
        await oauthGate;
        return Response.json({ access_token: 'ya29.shared-1', expires_in: 3599, token_type: 'Bearer' });
      },
    );

    const controllerA = new AbortController();
    const abortReason = new DOMException('caller A disconnected', 'AbortError');
    const sharedServices = services(fetcher);

    const callA = runPipeline(
      vertexPipelines.geminiGenerateContentCountTokens,
      { upstream: snapshot(), model: model('gemini-2.5-pro'), payload: GEMINI_BODY },
      sharedServices,
      { signal: controllerA.signal },
    );
    await oauthStartedPromise;

    const callB = runPipeline(
      vertexPipelines.geminiGenerateContentCountTokens,
      { upstream: snapshot(), model: model('gemini-2.5-pro'), payload: GEMINI_BODY },
      sharedServices,
    );

    controllerA.abort(abortReason);
    releaseOAuth();

    await expect(callA).rejects.toBe(abortReason);
    const resultB = await callB;
    expect(resultB.response.response.ok).toBe(true);
    expect(token).toHaveLength(1);
    expect(api).toHaveLength(1);
    expect(api[0]!.headers.get('authorization')).toBe('Bearer ya29.shared-1');
  });

  test('OAuth failure during a cached-token 401 retry cleanly short-circuits with the Google error', async () => {
    const staleState: VertexUpstreamState = {
      accessToken: { token: 'ya29.stale-retry-fail', expiresAt: Date.now() + 3_600_000 },
    };
    const { model, snapshot, services, runtimeRepo } = setup({ initialState: staleState });
    const oauthOutageBody = JSON.stringify({ error: 'temporarily_unavailable' });
    const { fetcher, api, token } = recordingFetcher(
      () => new Response('{"error":"expired"}', { status: 401 }),
      () => new Response(oauthOutageBody, {
        status: 503,
        headers: { 'content-type': 'application/json', 'retry-after': '15' },
      }),
    );

    const { response } = await runPipeline(
      vertexPipelines.geminiGenerateContentCountTokens,
      { upstream: snapshot(), model: model('gemini-2.5-pro'), payload: GEMINI_BODY },
      services(fetcher),
    );

    expect(api).toHaveLength(1);
    expect(token).toHaveLength(1);
    expect((runtimeRepo.getState() as VertexUpstreamState).accessToken).toBeNull();
    expect(response.response.ok).toBe(false);
    if (!response.response.ok && response.response.error.kind === 'http') {
      expect(response.response.error.head.status).toBe(503);
      expect(getHeader(response.response.error.head.headers, 'retry-after')).toBe('15');
      expect(new TextDecoder().decode(response.response.error.body)).toBe(oauthOutageBody);
    }
  });

  test('403 and 429 responses return verbatim without invalidating cached tokens or retrying', async () => {
    const cachedState: VertexUpstreamState = {
      accessToken: { token: 'ya29.valid-cached', expiresAt: Date.now() + 3_600_000 },
    };
    const { model, snapshot, services, runtimeRepo } = setup({ initialState: cachedState });
    let count = 0;
    const { fetcher, api, token } = recordingFetcher(() => {
      count += 1;
      if (count === 1) {
        return new Response('{"error":"forbidden"}', { status: 403 });
      }
      return new Response('{"error":"rate-limited"}', { status: 429, headers: { 'retry-after': '30' } });
    });

    const first = await runPipeline(
      vertexPipelines.geminiGenerateContentCountTokens,
      { upstream: snapshot(), model: model('gemini-2.5-pro'), payload: GEMINI_BODY },
      services(fetcher),
    );
    const second = await runPipeline(
      vertexPipelines.geminiGenerateContentCountTokens,
      { upstream: snapshot(), model: model('gemini-2.5-pro'), payload: GEMINI_BODY },
      services(fetcher),
    );

    expect(token).toHaveLength(0);
    expect(api).toHaveLength(2);
    expect((runtimeRepo.getState() as VertexUpstreamState).accessToken?.token).toBe('ya29.valid-cached');
    expect(first.response.response.ok).toBe(false);
    if (!first.response.response.ok && first.response.response.error.kind === 'http') {
      expect(first.response.response.error.head.status).toBe(403);
    }
    expect(second.response.response.ok).toBe(false);
    if (!second.response.response.ok && second.response.response.error.kind === 'http') {
      expect(second.response.response.error.head.status).toBe(429);
      expect(getHeader(second.response.response.error.head.headers, 'retry-after')).toBe('30');
    }
  });
});
