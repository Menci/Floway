import { expect, test } from 'vitest';

import { config, profile, rawModel, recentState, record, speedCatalog, usage } from './fixtures.ts';
import { kimiCodeUpstreamPlugin } from '../src/index.ts';
import { kimiCodePipelines } from '../src/pipelines/index.ts';
import { readKimiCodeUpstreamState } from '../src/state.ts';
import { HttpTransportError, type Fetcher } from '@floway-dev/http';
import { getHeader, isSecret, isStream, type HostScope, type Pipeline, type Result, type Stream } from '@floway-dev/pipeline';
import { unwrapSecret } from '@floway-dev/pipeline/transport';
import { priceRequest } from '@floway-dev/protocols/common';
import {
  runPipeline,
  stubUpstreamRuntimeRepo,
  stubUpstreamServices,
  testFetcher,
  withMockedFetch,
} from '@floway-dev/test-utils';
import {
  toUpstreamSnapshot,
  type HttpCaptureRequest,
  type UpstreamModel,
  type UpstreamPipelineResponse,
  type UpstreamRecord,
  type UpstreamRequestPayload,
  type UpstreamRuntimeRepo,
  type UpstreamServices,
  type UpstreamStreamError,
  type UpstreamStreamEvent,
} from '@floway-dev/upstream';

type KimiCodeOp = keyof typeof kimiCodePipelines;

const frames = {
  chat: 'data: {"id":"turn","object":"chat.completion.chunk","created":1,"model":"kimi-for-coding","choices":[{"index":0,"delta":{"content":"PONG"},"finish_reason":null}]}\n\ndata: [DONE]\n\n',
  responses: 'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","item_id":"msg","output_index":0,"content_index":0,"delta":"PONG"}\n\nevent: response.completed\ndata: {"type":"response.completed","response":{"id":"turn","object":"response","status":"completed","model":"kimi-for-coding","output":[]}}\n\n',
  messages: 'event: message_start\ndata: {"type":"message_start","message":{"id":"turn","type":"message","role":"assistant","model":"kimi-for-coding","content":[],"usage":{"input_tokens":1,"output_tokens":0}}}\n\nevent: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"PONG"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n',
};

interface ExecuteOptions {
  readonly anthropicBeta?: readonly string[];
  readonly repo?: UpstreamRuntimeRepo;
  readonly fetcher?: Fetcher;
  readonly capture?: (request: HttpCaptureRequest) => void;
  readonly version?: number;
}

const runTypedPipeline = async <Op extends KimiCodeOp, Req>(
  _op: Op,
  pipeline: Pipeline<Req, UpstreamPipelineResponse<Op>, UpstreamServices>,
  request: Req,
  options: ExecuteOptions,
): Promise<{
  readonly response: UpstreamPipelineResponse<Op>;
  readonly events: readonly Result<UpstreamStreamEvent<Op>, UpstreamStreamError>[];
  readonly backgroundCount: number;
}> => {
  const services = stubUpstreamServices({
    http: {
      fetcher: () => options.fetcher ?? testFetcher,
      ...(options.capture === undefined
        ? {}
        : {
            capture: req => {
              options.capture!(req);
              return {
                recordResponse: () => {},
                recordChunk: () => {},
                finish: () => {},
                cancel: () => {},
                fail: () => {},
              };
            },
          }),
    },
    repo: options.repo ?? stubUpstreamRuntimeRepo(),
  });
  const events: Result<UpstreamStreamEvent<Op>, UpstreamStreamError>[] = [];
  const result = await runPipeline(pipeline, request, services, {
    onResponse: async (res: UpstreamPipelineResponse<Op>, host: HostScope) => {
      if (res.response.ok && isStream(res.response.value)) {
        const stream = res.response.value as Stream<UpstreamStreamEvent<Op>, UpstreamStreamError>;
        for await (const item of host.open(stream)) events.push(item);
      }
    },
  });
  expect(result.background.every(item => item.status === 'fulfilled')).toBe(true);
  return { response: result.response, events, backgroundCount: result.background.length };
};

const runChat = (
  upstreamRecord: UpstreamRecord,
  model: UpstreamModel,
  payload: UpstreamRequestPayload<'openaiChatCompletions'>,
  options: ExecuteOptions = {},
) =>
  runTypedPipeline(
    'openaiChatCompletions',
    kimiCodePipelines.openaiChatCompletions,
    {
      upstream: toUpstreamSnapshot({ ...upstreamRecord, version: options.version ?? 1 }),
      model,
      payload,
    },
    options,
  );

const runResponses = (
  upstreamRecord: UpstreamRecord,
  model: UpstreamModel,
  payload: UpstreamRequestPayload<'openaiResponses'>,
  options: ExecuteOptions = {},
) =>
  runTypedPipeline(
    'openaiResponses',
    kimiCodePipelines.openaiResponses,
    {
      upstream: toUpstreamSnapshot({ ...upstreamRecord, version: options.version ?? 1 }),
      model,
      payload,
    },
    options,
  );

const runMessages = (
  upstreamRecord: UpstreamRecord,
  model: UpstreamModel,
  payload: UpstreamRequestPayload<'anthropicMessages'>,
  options: ExecuteOptions = {},
) =>
  runTypedPipeline(
    'anthropicMessages',
    kimiCodePipelines.anthropicMessages,
    {
      upstream: toUpstreamSnapshot({ ...upstreamRecord, version: options.version ?? 1 }),
      model,
      payload,
      anthropicBeta: options.anthropicBeta ?? [],
    },
    options,
  );

const runCountTokens = (
  upstreamRecord: UpstreamRecord,
  model: UpstreamModel,
  payload: UpstreamRequestPayload<'anthropicMessagesCountTokens'>,
  options: ExecuteOptions = {},
) =>
  runTypedPipeline(
    'anthropicMessagesCountTokens',
    kimiCodePipelines.anthropicMessagesCountTokens,
    {
      upstream: toUpstreamSnapshot({ ...upstreamRecord, version: options.version ?? 1 }),
      model,
      payload,
      anthropicBeta: options.anthropicBeta ?? [],
    },
    options,
  );

const createStatefulRepo = (initialState: unknown, version = 1) => {
  let state = initialState;
  const repo: UpstreamRuntimeRepo = {
    recordUpstreamMetric: async () => {},
    upstreams: {
      getById: async () => ({ ...record({ state }), version }),
      saveState: async (_id, mutate) => { state = mutate(state, version); },
    },
  };
  return { repo, read: () => readKimiCodeUpstreamState(state) };
};

test('plugin pipelines statically omit openaiResponsesCompact', () => {
  expect(Object.keys(kimiCodeUpstreamPlugin.pipelines).sort()).toEqual([
    'anthropicMessages',
    'anthropicMessagesCountTokens',
    'openaiChatCompletions',
    'openaiResponses',
  ]);
  expect('openaiResponsesCompact' in kimiCodeUpstreamPlugin.pipelines).toBe(false);
});

for (const protocol of ['chat', 'responses', 'messages'] as const) {
  test(`${protocol} forwards request fields, builds fresh authoritative headers without User-Agent spoofing, and consumes native SSE events`, async () => {
    const rec = record();
    let captured: Record<string, unknown> | null = null;
    const capturedRequests: HttpCaptureRequest[] = [];
    await withMockedFetch(async request => {
      if (request.url.endsWith('/models')) return Response.json({ data: [rawModel({ id: 'kimi-for-coding', display_name: 'K9.9 Preview' })] });
      const path = protocol === 'chat' ? '/chat/completions' : protocol === 'responses' ? '/responses' : '/messages';
      expect(request.url).toBe(`https://api.kimi.com/coding/v1${path}`);
      expect(request.method).toBe('POST');
      expect(request.headers.get('authorization')).toBe(`Bearer ${config.apiKey}`);
      expect(request.headers.get('x-client-leak')).toBeNull();
      expect(request.headers.get('user-agent')).toBeNull();
      expect(request.headers.get('anthropic-beta')).toBe(protocol === 'messages' ? 'future-beta' : null);
      captured = await request.json() as Record<string, unknown>;
      return new Response(frames[protocol], { headers: { 'content-type': 'text/event-stream', 'x-upstream': 'kept' } });
    }, async () => {
      const [model] = await kimiCodeUpstreamPlugin.getModels(rec, { fetcher: testFetcher, repo: stubUpstreamRuntimeRepo() });
      expect(model.id).toBe('kimi-k9.9-preview');
      expect(model.upstreamModelId).toBe('kimi-for-coding');
      expect(model.upstreamData).toEqual({ standardModelId: 'kimi-for-coding' });

      const payload = { thinking: { type: 'disabled' as const }, vendor_extension: { arbitrary: 'kept' } };
      const run = protocol === 'chat'
        ? await runChat(rec, model, { ...payload, messages: [{ role: 'user', content: 'hello' }] }, { capture: req => { capturedRequests.push(req); } })
        : protocol === 'responses'
          ? await runResponses(rec, model, { ...payload, input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] }] }, { capture: req => { capturedRequests.push(req); } })
          : await runMessages(rec, model, { ...payload, max_tokens: 64, messages: [{ role: 'user', content: 'hello' }] }, { anthropicBeta: ['future-beta'], capture: req => { capturedRequests.push(req); } });

      expect(captured).toMatchObject({ ...payload, model: 'kimi-for-coding', stream: true });
      expect(capturedRequests).toHaveLength(1);
      const headerNames = capturedRequests[0]!.headers.map(([name]) => name);
      if (protocol === 'messages') {
        expect(headerNames).toEqual(['anthropic-beta', 'authorization', 'content-type']);
      } else {
        expect(headerNames).toEqual(['authorization', 'content-type']);
      }
      const authValue = capturedRequests[0]!.headers.find(([name]) => name === 'authorization')?.[1];
      expect(isSecret(authValue)).toBe(true);
      expect(unwrapSecret(authValue!)).toBe(`Bearer ${config.apiKey}`);

      expect(run.response.response.ok).toBe(true);
      if (!run.response.response.ok) throw new Error('Expected ok response');
      expect(run.response.model).toEqual({ ...model, upstreamModelId: 'kimi-for-coding' });
      expect(run.response['outbound.http.head'].ok).toBe(true);
      if (!run.response['outbound.http.head'].ok) throw new Error('Expected http head');
      expect(getHeader(run.response['outbound.http.head'].value.headers, 'x-upstream')).toBe('kept');
      expect(run.events.every(item => item.ok)).toBe(true);
      const values = run.events.map(item => (item.ok ? item.value : null));
      expect(JSON.stringify(values)).toContain('PONG');
      expect(JSON.stringify(values)).toContain('"model":"kimi-for-coding"');
    });
  });
}

test.each([400, 401, 403, 404, 429, 500])('Kimi Code preserves upstream status %i, headers and body and forces /usages only on 403/429 (never arming on 400/401/404/500)', async status => {
  const rec = record();
  const stateRepo = createStatefulRepo(status === 403 || status === 429 ? recentState() : null);
  const probeUrls: string[] = [];
  const capturedUrls: string[] = [];
  const message = 'K3.1 Pro upstream error';
  await withMockedFetch(request => {
    if (request.url.endsWith('/models')) return Response.json({ data: [rawModel({ id: 'k3.1-pro' })] });
    if (request.url.endsWith('/usages')) {
      probeUrls.push(request.url);
      return Response.json(usage());
    }
    if (request.url.endsWith('/me')) {
      probeUrls.push(request.url);
      return Response.json(profile);
    }
    return Response.json({ error: { message, type: 'invalid_request_error' } }, { status, headers: { 'x-upstream': 'kept' } });
  }, async () => {
    const [model] = await kimiCodeUpstreamPlugin.getModels(rec, { fetcher: testFetcher, repo: stateRepo.repo });
    const run = await runChat(rec, model, {
      messages: [],
    }, { repo: stateRepo.repo, capture: req => { capturedUrls.push(req.url); } });

    expect(run.response['outbound.http.head'].ok).toBe(true);
    if (!run.response['outbound.http.head'].ok) throw new Error('Expected upstream head');
    expect(run.response['outbound.http.head'].value.status).toBe(status);
    expect(getHeader(run.response['outbound.http.head'].value.headers, 'x-upstream')).toBe('kept');
    expect(run.response.response.ok).toBe(false);
    if (run.response.response.ok) throw new Error('Expected upstream failure');
    expect(run.response.response.error.kind).toBe('protocol');
    if (run.response.response.error.kind !== 'protocol') throw new Error('Expected protocol error');
    expect(run.response.response.error.error).toEqual({
      error: { message, type: 'invalid_request_error' },
    });
    const expectsProbe = status === 403 || status === 429;
    expect(probeUrls).toEqual(expectsProbe ? ['https://api.kimi.com/coding/v1/usages'] : []);
    expect(run.backgroundCount).toBe(expectsProbe ? 1 : 0);
    // Detached probes never enter request HTTP capture.
    expect(capturedUrls).toEqual(['https://api.kimi.com/coding/v1/chat/completions']);
  });
});

test('transport errors return kind: transport and do not arm probes', async () => {
  const rec = record();
  const stateRepo = createStatefulRepo(null);
  const [model] = await withMockedFetch(
    () => Response.json({ data: [rawModel({ id: 'k3.1-pro' })] }),
    () => kimiCodeUpstreamPlugin.getModels(rec, { fetcher: testFetcher, repo: stateRepo.repo }),
  );
  const run = await runChat(
    rec,
    model,
    { messages: [] },
    {
      repo: stateRepo.repo,
      fetcher: async () => { throw new HttpTransportError(new Error('socket closed')); },
    },
  );
  expect(run.response['outbound.http.head'].ok).toBe(false);
  expect(run.response.response.ok).toBe(false);
  if (!run.response.response.ok) expect(run.response.response.error.kind).toBe('transport');
  expect(run.backgroundCount).toBe(0);
});

for (const protocol of ['chat', 'responses'] as const) {
  test.each([
    ['kimi-k3.1-pro', 'fast', 'k3.1-pro-highspeed', 'priority'],
    ['kimi-k3', 'priority', 'k3', 'default'],
    ['kimi-k3.1-pro', 'future-tier', 'k3.1-pro', 'future-tier'],
  ])(`${protocol} selects %s at requested tier %s using raw id %s and reports %s`, async (publicId, requestedTier, rawId, servedTier) => {
    const rec = record();
    await withMockedFetch(async request => {
      if (request.url.endsWith('/models')) return Response.json({ data: speedCatalog() });
      const body = await request.json() as Record<string, unknown>;
      expect(body).toMatchObject({ model: rawId, vendor_extension: 'kept' });
      expect(body.service_tier).toBe(servedTier);
      expect(request.url).toBe(`https://api.kimi.com/coding/v1/${protocol === 'chat' ? 'chat/completions' : 'responses'}`);
      const data = protocol === 'chat'
        ? `data: ${JSON.stringify({ id: 'turn', object: 'chat.completion.chunk', created: 1, model: rawId, choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 }, service_tier: body.service_tier === 'future-tier' ? 'future-tier' : 'default' })}\n\ndata: [DONE]\n\n`
        : ['response.created', 'response.in_progress', 'response.completed'].map(type => `event: ${type}\ndata: ${JSON.stringify({ type, response: { id: 'turn', object: 'response', status: type === 'response.completed' ? 'completed' : 'in_progress', output: [], model: rawId, service_tier: body.service_tier === 'future-tier' ? 'future-tier' : 'default' } })}\n\n`).join('');
      return new Response(data, { headers: { 'content-type': 'text/event-stream', 'x-upstream': 'kept' } });
    }, async () => {
      const model = (await kimiCodeUpstreamPlugin.getModels(rec, { fetcher: testFetcher, repo: stubUpstreamRuntimeRepo() })).find(m => m.id === publicId)!;
      const common = { service_tier: requestedTier, vendor_extension: 'kept' };
      const run = protocol === 'chat'
        ? await runChat(rec, model, { ...common, messages: [] })
        : await runResponses(rec, model, { ...common, input: [] });

      expect(run.response.response.ok).toBe(true);
      if (!run.response.response.ok) throw new Error('Expected ok response');
      expect(run.response.model).toEqual({ ...model, upstreamModelId: rawId });
      expect(run.response['outbound.http.head'].ok).toBe(true);
      if (!run.response['outbound.http.head'].ok) throw new Error('Expected http head');
      expect(getHeader(run.response['outbound.http.head'].value.headers, 'x-upstream')).toBe('kept');
      const events = run.events.map(item => {
        if (!item.ok) throw new Error(`Unexpected stream error: ${JSON.stringify(item.error)}`);
        return item.value;
      });
      expect(events.length).toBeGreaterThan(0);
      for (const event of events) {
        const resource = 'response' in event ? event.response : event;
        expect(resource).toMatchObject({ model: rawId, service_tier: servedTier });
        if (servedTier === 'priority') {
          expect(priceRequest(model.pricing!, { serviceTier: servedTier }).rates?.input_tokens).toBe(publicId === 'kimi-k3.1-pro' ? '0.000004' : '0.0000019');
        }
      }
    });
  });
}

test.each([
  ['kimi-k3.1-pro', 'fast', 'k3.1-pro-highspeed'],
  ['kimi-k3.1-pro', 'standard', 'k3.1-pro'],
  ['kimi-k3.1-pro', 'future-speed', 'k3.1-pro'],
])('Anthropic selects %s at speed %s using %s and stamps the requested known speed', async (publicId, speed, rawId) => {
  const rec = record();
  await withMockedFetch(async request => {
    if (request.url.endsWith('/models')) return Response.json({ data: speedCatalog() });
    const body = await request.json() as Record<string, unknown>;
    expect(body).toMatchObject({ model: rawId, vendor_extension: 'kept' });
    if (speed === 'future-speed') expect(body.speed).toBe(speed);
    else expect(body).not.toHaveProperty('speed');
    return new Response(frames.messages, { headers: { 'content-type': 'text/event-stream' } });
  }, async () => {
    const model = (await kimiCodeUpstreamPlugin.getModels(rec, { fetcher: testFetcher, repo: stubUpstreamRuntimeRepo() })).find(m => m.id === publicId)!;
    const extension = { vendor_extension: 'kept' };
    const run = await runMessages(rec, model, {
      ...extension,
      speed,
      max_tokens: 64,
      messages: [],
    });
    expect(run.response.response.ok).toBe(true);
    if (!run.response.response.ok) throw new Error('Expected ok response');
    expect(run.response.model).toEqual({ ...model, upstreamModelId: rawId });
    const events = run.events.map(item => {
      if (!item.ok) throw new Error('Unexpected stream error');
      return item.value;
    });
    const start = events.find(event => event.type === 'message_start');
    if (start?.type !== 'message_start') throw new Error('Expected message_start');
    if (speed === 'future-speed') expect(start.message.usage).not.toHaveProperty('speed');
    else expect(start.message.usage.speed).toBe(speed);
    if (speed === 'fast') {
      expect(priceRequest(model.pricing!, { serviceTier: start.message.usage.speed }).rates?.input_tokens).toBe('0.000004');
    }
    expect(events.some(event => event.type === 'message_stop')).toBe(true);
  });
});

test('Anthropic refuses fast on a standard-only model before issuing any inference request or probe', async () => {
  const rec = record();
  let requests = 0;
  await withMockedFetch(request => {
    requests++;
    expect(request.url).toBe('https://api.kimi.com/coding/v1/models');
    return Response.json({ data: speedCatalog() });
  }, async () => {
    const model = (await kimiCodeUpstreamPlugin.getModels(rec, { fetcher: testFetcher, repo: stubUpstreamRuntimeRepo() })).find(m => m.id === 'kimi-k3')!;
    const run = await runMessages(rec, model, {
      speed: 'fast',
      max_tokens: 64,
      messages: [],
    });
    expect(run.response['outbound.http.dialStartedAt']).toBeUndefined();
    expect(run.response.model).toBeUndefined();
    expect(run.response['outbound.http.head']).toEqual({ ok: true, value: { status: 400, headers: [] } });
    expect(run.backgroundCount).toBe(0);
    expect(run.response.response.ok).toBe(false);
    if (run.response.response.ok) throw new Error('Expected unsupported speed error');
    expect(run.response.response.error.kind).toBe('protocol');
    if (run.response.response.error.kind !== 'protocol') throw new Error('Expected protocol error');
    expect(run.response.response.error.error).toMatchObject({
      type: 'error',
      error: { type: 'invalid_request_error' },
    });
    expect(requests).toBe(1);
  });
});

for (const protocol of ['chat', 'responses', 'messages'] as const) {
  test(`${protocol} sends the catalog fast id for a matching opaque family and emits the resolved model`, async () => {
    const rec = record();
    await withMockedFetch(async request => {
      if (request.url.endsWith('/models')) {
        return Response.json({
          data: [
            rawModel({ id: 'kimi-for-coding', display_name: 'K9.9 Code' }),
            rawModel({ id: 'kimi-for-coding-highspeed', display_name: 'K9.9 Code Highspeed' }),
          ],
        });
      }
      expect(await request.json()).toMatchObject({ model: 'kimi-for-coding-highspeed' });
      return new Response(frames[protocol], { headers: { 'content-type': 'text/event-stream' } });
    }, async () => {
      const [model] = await kimiCodeUpstreamPlugin.getModels(rec, { fetcher: testFetcher, repo: stubUpstreamRuntimeRepo() });
      expect(model.id).toBe('kimi-k9.9-code');
      const run = protocol === 'chat'
        ? await runChat(rec, model, { service_tier: 'fast', messages: [] })
        : protocol === 'responses'
          ? await runResponses(rec, model, { service_tier: 'priority', input: [] })
          : await runMessages(rec, model, { speed: 'fast', max_tokens: 64, messages: [] });
      expect(run.response.response.ok).toBe(true);
      if (!run.response.response.ok) throw new Error('Expected ok response');
      expect(run.response.model).toEqual({ ...model, upstreamModelId: 'kimi-for-coding-highspeed' });
      expect(run.events.every(item => item.ok)).toBe(true);
    });
  });
}

for (const protocol of ['chat', 'responses', 'messages'] as const) {
  test(`${protocol} refuses the fast-only family under a standard speed selector with kind: protocol`, async () => {
    const rec = record();
    let requests = 0;
    await withMockedFetch(request => {
      requests++;
      expect(request.url).toBe('https://api.kimi.com/coding/v1/models');
      return Response.json({ data: speedCatalog() });
    }, async () => {
      const model = (await kimiCodeUpstreamPlugin.getModels(rec, { fetcher: testFetcher, repo: stubUpstreamRuntimeRepo() })).find(m => m.id === 'kimi-k2.7-code')!;
      const run = protocol === 'chat'
        ? await runChat(rec, model, { service_tier: 'standard', messages: [] })
        : protocol === 'responses'
          ? await runResponses(rec, model, { service_tier: 'standard', input: [] })
          : await runMessages(rec, model, { speed: 'standard', max_tokens: 64, messages: [] });
      expect(run.response['outbound.http.dialStartedAt']).toBeUndefined();
      expect(run.response.model).toBeUndefined();
      expect(run.response['outbound.http.head']).toEqual({ ok: true, value: { status: 400, headers: [] } });
      expect(run.backgroundCount).toBe(0);
      expect(run.response.response.ok).toBe(false);
      if (run.response.response.ok) throw new Error('Expected fast-only model error');
      expect(run.response.response.error.kind).toBe('protocol');
      if (run.response.response.error.kind !== 'protocol') throw new Error('Expected protocol error');
      expect(run.response.response.error.error).toMatchObject({
        ...(protocol === 'messages' ? { type: 'error' } : {}),
        error: { type: 'invalid_request_error' },
      });
      expect(requests).toBe(1);
    });
  });
}

for (const speed of ['standard', 'fast'] as const) {
  test(`count_tokens selects the fast-only lane only for explicit fast (${speed}), emits resolved model, and never arms probes`, async () => {
    const rec = record();
    const stateRepo = createStatefulRepo(null);
    let counts = 0;
    let probeCalls = 0;
    await withMockedFetch(async request => {
      if (request.url.endsWith('/models')) return Response.json({ data: speedCatalog() });
      if (request.url.endsWith('/usages') || request.url.endsWith('/me')) {
        probeCalls++;
        return Response.json({});
      }
      counts++;
      expect(request.url).toBe('https://api.kimi.com/coding/v1/messages/count_tokens');
      expect(await request.json()).toMatchObject({ model: 'kimi-for-coding-highspeed' });
      return Response.json({ input_tokens: 7 });
    }, async () => {
      const model = (await kimiCodeUpstreamPlugin.getModels(rec, { fetcher: testFetcher, repo: stateRepo.repo })).find(m => m.id === 'kimi-k2.7-code')!;
      const run = await runCountTokens(rec, model, {
        messages: [],
        max_tokens: 1,
        speed,
      }, { repo: stateRepo.repo });
      expect(run.backgroundCount).toBe(0);
      expect(probeCalls).toBe(0);
      if (speed === 'fast') {
        expect(run.response['outbound.http.head'].ok).toBe(true);
        if (run.response['outbound.http.head'].ok) {
          expect(run.response['outbound.http.head'].value.status).toBe(200);
        }
        expect(run.response.response.ok).toBe(true);
        if (run.response.response.ok) {
          expect(run.response.response.value).toEqual({ input_tokens: 7 });
        }
        expect(run.response.model).toEqual({ ...model, upstreamModelId: 'kimi-for-coding-highspeed' });
      } else {
        expect(run.response['outbound.http.dialStartedAt']).toBeUndefined();
        expect(run.response.model).toBeUndefined();
        expect(run.response['outbound.http.head']).toEqual({ ok: true, value: { status: 400, headers: [] } });
        expect(run.response.response.ok).toBe(false);
        if (!run.response.response.ok) {
          expect(run.response.response.error.kind).toBe('protocol');
        }
      }
      expect(counts).toBe(speed === 'fast' ? 1 : 0);
    });
  });
}

test('count_tokens emits the selected fast variant on Space response model', async () => {
  const rec = record();
  await withMockedFetch(async request => {
    if (request.url.endsWith('/models')) return Response.json({ data: speedCatalog() });
    expect(await request.json()).toMatchObject({ model: 'k3.1-pro-highspeed' });
    return Response.json({ input_tokens: 9 });
  }, async () => {
    const model = (await kimiCodeUpstreamPlugin.getModels(rec, { fetcher: testFetcher, repo: stubUpstreamRuntimeRepo() })).find(m => m.id === 'kimi-k3.1-pro')!;
    const run = await runCountTokens(rec, model, {
      messages: [],
      max_tokens: 1,
      speed: 'fast',
    });
    expect(run.response.response.ok).toBe(true);
    expect(run.response.model).toEqual({ ...model, upstreamModelId: 'k3.1-pro-highspeed' });
  });
});

test('chat completions stream completeness honors payload.n expectedChoices', async () => {
  const rec = record();
  const incompleteForTwoChoices = 'data: {"id":"turn","object":"chat.completion.chunk","created":1,"model":"kimi-for-coding","choices":[{"index":0,"delta":{"content":"only-0"},"finish_reason":"stop"}]}\n\n';
  await withMockedFetch(request => {
    if (request.url.endsWith('/models')) return Response.json({ data: [rawModel({ id: 'kimi-for-coding', display_name: 'K9.9 Preview' })] });
    return new Response(incompleteForTwoChoices, { headers: { 'content-type': 'text/event-stream' } });
  }, async () => {
    const [model] = await kimiCodeUpstreamPlugin.getModels(rec, { fetcher: testFetcher, repo: stubUpstreamRuntimeRepo() });
    const run = await runChat(rec, model, {
      messages: [{ role: 'user', content: 'hi' }],
      n: 2,
    });
    expect(run.response.response.ok).toBe(true);
    const last = run.events.at(-1);
    expect(last?.ok).toBe(false);
    if (last && !last.ok) expect(last.error.kind).toBe('incomplete');
  });
});

test('active usage and account probes persist state via detach when state is stale without entering HTTP capture', async () => {
  const rec = record({ state: null });
  const stateRepo = createStatefulRepo(null);
  const capturedUrls: string[] = [];
  await withMockedFetch(request => {
    if (request.url.endsWith('/models')) return Response.json({ data: [rawModel({ id: 'kimi-for-coding', display_name: 'K9.9 Preview' })] });
    if (request.url.endsWith('/usages')) return Response.json(usage());
    if (request.url.endsWith('/me')) return Response.json(profile);
    return new Response(frames.chat, { headers: { 'content-type': 'text/event-stream' } });
  }, async () => {
    const [model] = await kimiCodeUpstreamPlugin.getModels(rec, { fetcher: testFetcher, repo: stateRepo.repo });
    const run = await runChat(rec, model, {
      messages: [{ role: 'user', content: 'hi' }],
    }, { repo: stateRepo.repo, capture: req => { capturedUrls.push(req.url); } });
    expect(run.response.response.ok).toBe(true);
    expect(stateRepo.read().usageProbe?.observation?.data).toEqual(usage());
    expect(stateRepo.read().accountProbe?.observation?.data.userId).toBe('fake-user');
    expect(capturedUrls).toEqual(['https://api.kimi.com/coding/v1/chat/completions']);
  });
});
