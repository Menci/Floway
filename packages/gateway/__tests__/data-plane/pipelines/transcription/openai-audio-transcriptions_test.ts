import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

import { DATA_PLANE_HTTP_ROUTES_BY_ID } from '../../../../src/data-plane/http/routes-table.ts';
import {
  servePipelineHttp,
  type HttpPipelineEntry,
  type HttpPipelineEntryInput,
  type HttpPipelineEntryOutput,
} from '../../../../src/data-plane/http/serve-pipeline-http.ts';
import {
  gatewayBaseFacts,
  type GatewayAuth,
  type SelectedCandidate,
  type UsageEntry,
} from '../../../../src/data-plane/pipelines/common/facts.ts';
import { createGatewayServices, type GatewayServices } from '../../../../src/data-plane/pipelines/common/services.ts';
import { stripAuthHeadersStage } from '../../../../src/data-plane/pipelines/common/stages/strip-auth-headers.ts';
import { createOpenAIAudioTranscriptionsHttpPipeline } from '../../../../src/data-plane/pipelines/transcription/openai-audio-transcriptions/http.ts';
import { openaiAudioTranscriptionUsageMeasurement } from '../../../../src/data-plane/pipelines/transcription/openai-audio-transcriptions/lib/usage.ts';
import { openDumpAccumulator } from '../../../../src/dump/accumulator.ts';
import { initDumpBroker, initDumpStore } from '../../../../src/dump/registry.ts';
import type { AuthVars } from '../../../../src/middleware/auth.ts';
import type { ApiKey, User } from '../../../../src/repo/types.ts';
import { flagDefaultsForKind } from '../../../../src/upstreams/plugins.ts';
import { installDumpStubs } from '../../../dump/test-fixtures.ts';
import { InMemoryRepo } from '../../../repo/memory.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { asEntry, optional, required, type Deferred, type Pipeline } from '@floway-dev/pipeline';
import {
  createUpstreamDialStage,
  defaultParseResponseConfig,
  httpTerminal,
  serializeModelFieldOpenAIAudioTranscriptionBody,
  upstreamEntrySlots,
  upstreamExitSlots,
  upstreamOperationFacts,
  type Fetcher,
  type UpstreamKind,
  type UpstreamModel,
  type UpstreamPlugin,
  type UpstreamRecord,
} from '@floway-dev/upstream';

const SERVER_SECRET = '33'.repeat(32);

const wrapHttpHandlerAsEntry = (
  handler: Pipeline<
    HttpPipelineEntryInput,
    HttpPipelineEntryOutput,
    GatewayServices,
    keyof HttpPipelineEntryInput,
    keyof HttpPipelineEntryOutput
  >,
): HttpPipelineEntry => asEntry(gatewayBaseFacts.compose('test-audio-http-entry', {
  entry: {
    'http.url': required<string>(),
    'http.method': required<string>(),
    'http.headers': required<HttpHeaders>(),
    'http.body': required<Uint8Array | null>(),
    'serve.startedAt': required<number>(),
    auth: required<GatewayAuth>(),
  },
  exit: {
    http: required<HttpResponseFact | null>(),
    selectedCandidate: optional<SelectedCandidate>(),
    usage: optional<Deferred<readonly UsageEntry[]>>(),
  },
  stages: [stripAuthHeadersStage],
  ending: gatewayBaseFacts.defineStage({
    name: 'test-audio-dispatch',
    request: {
      needs: {
        'http.url': required<string>(),
        'http.method': required<string>(),
        'http.headers': required<HttpHeaders>(),
        'http.body': required<Uint8Array | null>(),
        'serve.startedAt': required<number>(),
        auth: required<GatewayAuth>(),
      },
    },
    into: {
      handler: {
        response: {
          needs: {
            http: required<HttpResponseFact | null>(),
            selectedCandidate: optional<SelectedCandidate>(),
            usage: optional<Deferred<readonly UsageEntry[]>>(),
          },
        },
      },
    },
    execute: async (facts, scope) => await scope.into.handler(facts),
  }),
  targets: { handler },
}));

const makeAudioPlugin = (): UpstreamPlugin => {
  const space = upstreamOperationFacts<'openaiAudioTranscriptions'>();
  const pipeline = space.compose('test-custom:audio-transcriptions', {
    entry: upstreamEntrySlots<'openaiAudioTranscriptions'>(),
    exit: upstreamExitSlots<'openaiAudioTranscriptions'>(),
    stages: [
      createUpstreamDialStage<'openaiAudioTranscriptions'>({
        name: 'test-custom:audio-transcriptions:dial',
        prepare: ({ upstream, model, payload, 'http.headers': headers }) => {
          const encoded = serializeModelFieldOpenAIAudioTranscriptionBody(payload, model.upstreamModelId);
          return {
            ok: true,
            value: {
              url: `${(upstream.config as { baseUrl: string }).baseUrl}/v1/audio/transcriptions`,
              headers: [...headers, ['content-type', encoded.contentType]],
              body: encoded.body,
            },
          };
        },
        parse: defaultParseResponseConfig('openaiAudioTranscriptions'),
      }),
    ],
    ending: httpTerminal,
  });

  return {
    kind: 'custom',
    defaultFlags: flagDefaultsForKind('custom'),
    pipelines: { openaiAudioTranscriptions: pipeline },
    getModels: async () => [],
  };
};

const transcriptionForm = (fields: readonly [string, string][] = []): FormData => {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'audio/wav' }), 'meeting.wav');
  for (const [name, value] of fields) form.append(name, value);
  form.append('model', 'gpt-4o-transcribe');
  return form;
};

const setupAudioApp = async (fetcher: Fetcher) => {
  const repo = new InMemoryRepo();
  const user: User = (await repo.users.getById(1))!;
  const apiKey: ApiKey = {
    id: 'key_audio',
    userId: user.id,
    name: 'audio-key',
    key: 'sk-audio-key',
    serverSecret: SERVER_SECRET,
    createdAt: '2026-01-01T00:00:00.000Z',
    upstreamIds: null,
    randomizeUpstreams: false,
    deletedAt: null,
    dumpRetentionSeconds: null,
    openaiResponsesRetentionSeconds: 0,
  };
  await repo.apiKeys.save(apiKey);

  const upstream: UpstreamRecord = {
    id: 'up-audio',
    kind: 'custom',
    name: 'Audio Upstream',
    enabled: true,
    usageRefreshIntervalMinutes: 0,
    sortOrder: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    config: { baseUrl: 'https://audio.test', apiKey: 'sk-audio', endpoints: {}, ingressHeadersRules: [] },
    state: null,
    flagOverrides: {},
    disabledPublicModelIds: [],
    proxyFallbackList: [],
    modelPrefix: null,
    hue: 210,
  };
  const model: UpstreamModel = {
    id: 'gpt-4o-transcribe',
    upstreamModelId: 'gpt-4o-transcribe-up',
    limits: {},
    kind: 'transcription',
    endpoints: { openaiAudioTranscriptions: {} },
    opaqueBlobCompatibilityScope: { bindToUpstream: true },
    enabledFlags: [],
    pricing: {
      entries: [{
        rates: {
          input_tokens: '0.000001',
          input_audio_tokens: '0.000002',
          output_tokens: '0.000004',
          input_audio_seconds: '0.0001',
        },
      }],
    },
  };
  await repo.upstreams.insert({
    upstream,
    modelsWrite: {
      models: [{ model, source: 'manual' }],
      cacheAction: { kind: 'set-fresh', revision: 1, fetchedAt: Date.now() },
    },
  });

  const plugins = { custom: makeAudioPlugin() } as Readonly<Record<UpstreamKind, UpstreamPlugin>>;
  const entry = wrapHttpHandlerAsEntry(createOpenAIAudioTranscriptionsHttpPipeline(plugins));
  const background: Promise<unknown>[] = [];
  const services = createGatewayServices({
    repo,
    runtimeLocation: 'TEST',
    plugins,
    serverSecret: SERVER_SECRET,
    fetcher: async () => fetcher,
    unwrappedFetcher: async () => fetcher,
  });

  const app = new Hono<{ Variables: AuthVars }>();
  app.use('*', async (c, next) => {
    c.set('apiKey', apiKey);
    c.set('user', user);
    await next();
  });
  app.post('/v1/audio/transcriptions', c => servePipelineHttp(c, {
    entry,
    panicResponse: DATA_PLANE_HTTP_ROUTES_BY_ID.openaiAudioTranscriptions.panicResponse,
    plugins,
    repo,
    runtimeLocation: 'TEST',
    waitUntil: work => { background.push(work); },
    services,
  }));

  const flush = async () => {
    await Promise.all(background.splice(0));
  };

  return { app, repo, flush };
};

describe('transcription/openai-audio-transcriptions pipeline', () => {
  it('preserves multipart fields, vendor content-type/headers, token split usage, and raw non-JSON text responses', async () => {
    let upstreamForm: FormData | undefined;
    let mode: 'json-tokens' | 'text-vtt' | 'whisper-duration' = 'json-tokens';

    const fetcher: Fetcher = async (_url, init) => {
      const headers = new Headers(init?.headers);
      upstreamForm = await new Response(init?.body as BodyInit, { headers }).formData();
      if (mode === 'text-vtt') {
        return new Response('WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nhello\n', {
          status: 200,
          headers: { 'content-type': 'text/vtt; charset=utf-8' },
        });
      }
      if (mode === 'whisper-duration') {
        return Response.json({ task: 'transcribe', duration: 91.8, text: 'hello' });
      }
      return new Response(JSON.stringify({
        text: 'hello world',
        usage: {
          type: 'tokens',
          input_tokens: 14,
          input_token_details: { text_tokens: 4, audio_tokens: 10 },
          output_tokens: 45,
          total_tokens: 59,
        },
      }), {
        status: 200,
        headers: { 'content-type': 'Application/Vnd.OpenAI+JSON; charset=utf-8', 'x-provider-trace': 'trace-a' },
      });
    };

    const { app, repo, flush } = await setupAudioApp(fetcher);

    // 1. JSON + split audio/text tokens + multiplicity preserved.
    const jsonRes = await app.request('/v1/audio/transcriptions', {
      method: 'POST',
      body: transcriptionForm([
        ['language', 'en'],
        ['timestamp_granularities[]', 'word'],
        ['timestamp_granularities[]', 'segment'],
      ]),
    });
    expect(jsonRes.status).toBe(200);
    expect(jsonRes.headers.get('content-type')).toBe('Application/Vnd.OpenAI+JSON; charset=utf-8');
    expect(jsonRes.headers.get('x-provider-trace')).toBe('trace-a');
    expect(await jsonRes.json()).toMatchObject({ text: 'hello world' });
    expect(upstreamForm?.get('model')).toBe('gpt-4o-transcribe-up');
    expect(upstreamForm?.getAll('timestamp_granularities[]')).toEqual(['word', 'segment']);
    const file = upstreamForm?.get('file') as File;
    expect(file.name).toBe('meeting.wav');
    expect(file.type).toBe('audio/wav');
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]));

    await flush();
    const [usageAfterJson] = await repo.usage.listAll();
    expect(usageAfterJson?.requests).toBe(1);
    expect(usageAfterJson?.metrics).toEqual([
      { metric: 'input_tokens', quantity: '4', unitPrice: '0.000001' },
      { metric: 'input_audio_tokens', quantity: '10', unitPrice: '0.000002' },
      { metric: 'output_tokens', quantity: '45', unitPrice: '0.000004' },
    ]);

    // 2. Raw text/vtt scalar preserves exact bytes and content-type.
    mode = 'text-vtt';
    const vttRes = await app.request('/v1/audio/transcriptions', {
      method: 'POST',
      body: transcriptionForm([['response_format', 'vtt']]),
    });
    expect(vttRes.status).toBe(200);
    expect(vttRes.headers.get('content-type')).toBe('text/vtt; charset=utf-8');
    expect(await vttRes.text()).toContain('WEBVTT');
    await flush();

    // 3. Whisper verbose duration records input_audio_seconds.
    mode = 'whisper-duration';
    const durRes = await app.request('/v1/audio/transcriptions', {
      method: 'POST',
      body: transcriptionForm([['response_format', 'verbose_json']]),
    });
    expect(durRes.status).toBe(200);

    await flush();
    const usageRows = await repo.usage.listAll();
    expect(usageRows).toHaveLength(1);
    expect(usageRows[0]?.requests).toBe(3);
    expect(usageRows[0]?.metrics).toEqual([
      { metric: 'input_tokens', quantity: '4', unitPrice: '0.000001' },
      { metric: 'input_audio_tokens', quantity: '10', unitPrice: '0.000002' },
      { metric: 'output_tokens', quantity: '45', unitPrice: '0.000004' },
      { metric: 'input_audio_seconds', quantity: '91.8', unitPrice: '0.0001' },
    ]);

    expect(() => openaiAudioTranscriptionUsageMeasurement({
      usage: { type: 'tokens', input_tokens: 14, output_tokens: 45, total_tokens: 58 },
    })).toThrow(/total_tokens must equal/);
  });

  it('streams SSE through transcript.text.done without [DONE], surfaces stream errors and bodyless SSE, and rejects invalid multipart', async () => {
    let mode: 'sse-ok' | 'sse-premature-eof' | 'sse-native-error' | 'sse-empty-body' = 'sse-ok';
    const fetcher: Fetcher = async () => {
      if (mode === 'sse-empty-body') {
        return new Response(null, {
          status: 200,
          headers: { 'content-type': 'text/event-stream', 'x-empty-trace': 'empty-sse' },
        });
      }
      if (mode === 'sse-premature-eof') {
        return new Response('data: {"type":"transcript.text.delta","delta":"partial"}\n\n', {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      if (mode === 'sse-native-error') {
        return new Response(
          'data: {"type":"transcript.text.delta","delta":"partial"}\n\ndata: {"error":{"code":"vendor_failure","message":"boom"}}\n\n',
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        );
      }
      return new Response([
        'data: {"type":"transcript.text.delta","delta":"hel"}',
        '',
        'data: {"type":"transcript.text.done","text":"hello","usage":{"type":"tokens","input_tokens":3,"output_tokens":1,"total_tokens":4}}',
        '',
      ].join('\n'), {
        status: 201,
        headers: { 'content-type': 'Text/Event-Stream; charset=utf-8', 'x-stream-trace': 'trace-sse' },
      });
    };

    const { app, repo, flush } = await setupAudioApp(fetcher);

    // 1. Streaming success opens 200, omits [DONE], records usage & neutral perf.
    const sseRes = await app.request('/v1/audio/transcriptions', {
      method: 'POST',
      body: transcriptionForm([['stream', 'true']]),
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get('x-stream-trace')).toBe('trace-sse');
    const sseText = await sseRes.text();
    expect(sseText).toContain('transcript.text.delta');
    expect(sseText).toContain('transcript.text.done');
    expect(sseText).not.toContain('[DONE]');

    // 2. Premature EOF -> data-only OpenAI error frame, errorsNoOutput += 1.
    mode = 'sse-premature-eof';
    const eofRes = await app.request('/v1/audio/transcriptions', {
      method: 'POST',
      body: transcriptionForm([['stream', 'true']]),
    });
    expect(eofRes.status).toBe(200);
    expect(await eofRes.text()).toContain('data: {"error":');

    // 3. Native wire error event preserved verbatim.
    mode = 'sse-native-error';
    const nativeErrRes = await app.request('/v1/audio/transcriptions', {
      method: 'POST',
      body: transcriptionForm([['stream', 'true']]),
    });
    expect(nativeErrRes.status).toBe(200);
    expect(await nativeErrRes.text()).toContain('data: {"error":{"code":"vendor_failure","message":"boom"}}\n\n');

    // 4. Bodyless SSE -> 502 preserving upstream headers.
    mode = 'sse-empty-body';
    const emptyRes = await app.request('/v1/audio/transcriptions', {
      method: 'POST',
      body: transcriptionForm([['stream', 'true']]),
    });
    expect(emptyRes.status).toBe(502);
    expect(emptyRes.headers.get('x-empty-trace')).toBe('empty-sse');

    // 5. Invalid multipart / missing file / non-multipart -> 400.
    expect((await app.request('/v1/audio/transcriptions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })).status).toBe(400);
    expect((await app.request('/v1/audio/transcriptions', {
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data; boundary=bad' },
      body: 'corrupt',
    })).status).toBe(400);

    await flush();
    const usageRows = await repo.usage.listAll();
    expect(usageRows).toHaveLength(1);
    expect(usageRows[0]?.metrics.map(m => ({ metric: m.metric, quantity: m.quantity }))).toEqual([
      { metric: 'input_tokens', quantity: '3' },
      { metric: 'output_tokens', quantity: '1' },
    ]);
    const [perf] = await repo.performance.listAll();
    expect(perf).toMatchObject({ operation: 'audio_transcription', neutral: 1, errorsNoOutput: 3 });
  });

  it('converts malformed non-error JSON SSE events to internal OpenAI error frames and calls dump.failed', async () => {
    const stubs = installDumpStubs(initDumpStore, initDumpBroker);
    const fetcher: Fetcher = async () => new Response(
      'data: {"delta":"oops"}\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    );

    const { repo } = await setupAudioApp(fetcher);
    const user: User = (await repo.users.getById(1))!;
    const apiKey: ApiKey = { ...(await repo.apiKeys.getById('key_audio'))!, dumpRetentionSeconds: 3600 };
    const dump = openDumpAccumulator({
      apiKey,
      method: 'POST',
      path: '/v1/audio/transcriptions',
      headers: [],
      requestBody: new Uint8Array(0),
      repo,
    })!;
    const failedSpy = vi.spyOn(dump, 'failed');
    const errorSpy = vi.spyOn(dump, 'error');

    const plugins = { custom: makeAudioPlugin() } as Readonly<Record<UpstreamKind, UpstreamPlugin>>;
    const services = createGatewayServices({
      repo,
      runtimeLocation: 'TEST',
      plugins,
      serverSecret: SERVER_SECRET,
      dump,
      fetcher: async () => fetcher,
      unwrappedFetcher: async () => fetcher,
    });
    const entry = wrapHttpHandlerAsEntry(createOpenAIAudioTranscriptionsHttpPipeline(plugins));
    const background: Promise<unknown>[] = [];
    const app = new Hono<{ Variables: AuthVars }>();
    app.use('*', async (c, next) => {
      c.set('apiKey', apiKey);
      c.set('user', user);
      await next();
    });
    app.post('/v1/audio/transcriptions', c => servePipelineHttp(c, {
      entry,
      panicResponse: DATA_PLANE_HTTP_ROUTES_BY_ID.openaiAudioTranscriptions.panicResponse,
      plugins,
      repo,
      runtimeLocation: 'TEST',
      waitUntil: work => { background.push(work); },
      services,
    }));

    const res = await app.request('/v1/audio/transcriptions', {
      method: 'POST',
      body: transcriptionForm([['stream', 'true']]),
    });
    expect(res.status).toBe(200);
    const bodyText = await res.text();
    expect(bodyText).not.toContain('data: {"delta":"oops"}');
    const dataLine = bodyText.split('\n').find(line => line.startsWith('data: '));
    expect(dataLine).toBeDefined();
    expect(JSON.parse(dataLine!.slice('data: '.length))).toMatchObject({
      error: {
        type: 'internal_error',
        provider_specific_fields: expect.objectContaining({ stack: expect.any(String) }),
      },
    });
    expect(failedSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).not.toHaveBeenCalled();

    await Promise.all(background.splice(0));
    const beforeWrite = stubs.stored.length;
    await dump.write({ status: 200, headers: [] });
    expect(stubs.stored[beforeWrite]?.record.meta.error).toMatchObject({ kind: 'failed' });
  });
});
