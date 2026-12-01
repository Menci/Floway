import { expect, test } from 'vitest';

import { config, rawModel, recentState, record, speedCatalog } from './fixtures.ts';
import { kimiCodeUpstreamPlugin } from '../src/index.ts';
import { kimiCodeRequestHeaders } from '../src/pipelines/index.ts';
import { getHeader } from '@floway-dev/http';
import { asEntry } from '@floway-dev/pipeline';
import { priceRequest } from '@floway-dev/protocols/common';
import {
  collectManagedStream,
  createTestHostScope,
  stubUpstreamRuntimeRepo,
  stubUpstreamServices,
  testFetcher,
  withMockedFetch,
} from '@floway-dev/test-utils';
import {
  toUpstreamSnapshot,
  type UpstreamFetcherOptions,
  type UpstreamModel,
  type UpstreamOperation,
  type UpstreamPayload,
  type UpstreamRuntimeRepo,
} from '@floway-dev/upstream';

const frames = {
  chat: 'data: {"id":"turn","object":"chat.completion.chunk","created":1,"model":"kimi-for-coding","choices":[{"index":0,"delta":{"content":"PONG"},"finish_reason":null}]}\n\ndata: [DONE]\n\n',
  responses: 'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","item_id":"msg","output_index":0,"content_index":0,"delta":"PONG"}\n\nevent: response.completed\ndata: {"type":"response.completed","response":{"id":"turn","object":"response","status":"completed","model":"kimi-for-coding","output":[]}}\n\n',
  messages: 'event: message_start\ndata: {"type":"message_start","message":{"id":"turn","type":"message","role":"assistant","model":"kimi-for-coding","content":[],"usage":{"input_tokens":1,"output_tokens":0}}}\n\nevent: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"PONG"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n',
};

const runKimiOp = async <Op extends UpstreamOperation>(
  op: Op,
  model: UpstreamModel,
  payload: UpstreamPayload<Op>,
  options: {
    readonly repo?: UpstreamRuntimeRepo;
    readonly onFetcher?: (options: UpstreamFetcherOptions | undefined) => void;
    readonly expectBackgroundErrors?: number;
  } = {},
) => {
  const entry = asEntry(kimiCodeUpstreamPlugin.pipelines[op]!);
  const { host, errors, settle } = createTestHostScope();
  const call = host.run(
    entry,
    { 'http.headers': [['x-client-header', 'must-drop']], upstream: toUpstreamSnapshot(record()), model, payload },
    {
      services: stubUpstreamServices({
        repo: options.repo ?? stubUpstreamRuntimeRepo(),
        fetcher: async (_upstream, fetchOpts) => {
          options.onFetcher?.(fetchOpts);
          return testFetcher;
        },
      }),
    },
  );
  const result = await call;
  const collected = result.outcome.kind === 'stream' ? await collectManagedStream(host, result.outcome.stream) : null;
  host.discard(call);
  host.close();
  await settle();
  expect(errors).toHaveLength(options.expectBackgroundErrors ?? 0);
  return { result, collected };
};

test('Kimi Code wraps Authorization in Secret and omits unsupported openaiResponsesCompact', () => {
  expect(() => getHeader(kimiCodeRequestHeaders(config), 'authorization')).toThrow(TypeError);
  expect(kimiCodeUpstreamPlugin.pipelines.openaiResponsesCompact).toBeUndefined();
});

for (const protocol of ['chat', 'responses', 'messages'] as const) test(`${protocol} forwards request fields and consumes native SSE events`, async () => {
  let captured: Record<string, unknown> | null = null;
  await withMockedFetch(async request => {
    if (request.url.endsWith('/models')) return Response.json({ data: [rawModel({ id: 'kimi-for-coding', display_name: 'K9.9 Preview' })] });
    const path = protocol === 'chat' ? '/chat/completions' : protocol === 'responses' ? '/responses' : '/messages';
    expect(request.url).toBe(`https://api.kimi.com/coding/v1${path}`);
    expect(request.method).toBe('POST');
    expect(request.headers.get('authorization')).toBe(`Bearer ${config.apiKey}`);
    expect(request.headers.get('x-client-header')).toBeNull();
    expect(request.headers.get('anthropic-beta')).toBe(protocol === 'messages' ? 'future-beta' : null);
    captured = await request.json() as Record<string, unknown>;
    return new Response(frames[protocol], { headers: { 'content-type': 'text/event-stream', 'x-upstream': 'kept' } });
  }, async () => {
    const [model] = await kimiCodeUpstreamPlugin.getModels(record(), { fetcher: testFetcher, repo: stubUpstreamRuntimeRepo() });
    expect(model?.id).toBe('kimi-k9.9-preview');
    expect(model?.upstreamModelId).toBe('kimi-for-coding');
    expect(model?.upstreamData).toEqual({ standardModelId: 'kimi-for-coding' });
    const payload = { thinking: { type: 'disabled' as const }, vendor_extension: { arbitrary: 'kept' } };
    const { result, collected } = protocol === 'chat'
      ? await runKimiOp('openaiChatCompletions', model!, { ...payload, model: model!.id, messages: [{ role: 'user', content: 'hello' }] })
      : protocol === 'responses'
        ? await runKimiOp('openaiResponses', model!, { ...payload, model: model!.id, input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] }] })
        : await runKimiOp('anthropicMessages', model!, { body: { ...payload, model: model!.id, max_tokens: 64, messages: [{ role: 'user', content: 'hello' }] }, anthropicBeta: ['future-beta'] });
    expect(captured).toMatchObject({ ...payload, model: 'kimi-for-coding', stream: true });
    // Standard lane matches model.upstreamModelId, so usageModelKey is omitted.
    expect(Object.hasOwn(result, 'usageModelKey')).toBe(false);
    expect(result.outcome.kind).toBe('stream');
    expect(getHeader(result.http!.headers, 'x-upstream')).toBe('kept');
    expect(collected?.ok).toBe(true);
    expect(JSON.stringify(collected?.items)).toContain('PONG');
    expect(JSON.stringify(collected?.items)).toContain('"model":"kimi-for-coding"');
  });
});

test.each([400, 429])('Kimi Code preserves upstream status %i, headers and body, omits usageModelKey, and forces usage probe only on 429/403', async status => {
  const repo: UpstreamRuntimeRepo = {
    recordUpstreamMetric: async () => {},
    upstreams: {
      getById: async () => ({ ...record({ state: recentState() }), version: 1 }),
      saveState: async () => {},
    },
  };
  const usageCalls: string[] = [];
  const fetchPurposes: (UpstreamFetcherOptions | undefined)[] = [];
  const message = 'K3.1 Pro does not support disabled thinking mode';
  await withMockedFetch(request => {
    if (request.url.endsWith('/models')) return Response.json({ data: speedCatalog() });
    if (request.url.endsWith('/usages')) {
      usageCalls.push(request.url);
      return Response.json({ usages: {} }, { status: 503 });
    }
    return Response.json({ error: { message, type: 'invalid_request_error' } }, { status, headers: { 'x-upstream': 'kept' } });
  }, async () => {
    const models = await kimiCodeUpstreamPlugin.getModels(record(), { fetcher: testFetcher, repo });
    const model = models.find(candidate => candidate.id === 'kimi-k3.1-pro')!;
    const { result } = await runKimiOp(
      'openaiChatCompletions',
      model,
      { model: model.id, service_tier: 'fast', messages: [], thinking: { type: 'disabled' } } as never,
      {
        repo,
        onFetcher: opts => { fetchPurposes.push(opts); },
        expectBackgroundErrors: status === 429 ? 1 : 0,
      },
    );
    expect(result.outcome.kind).toBe('error');
    if (result.outcome.kind !== 'error') throw new Error('Expected upstream failure');
    expect(result.http?.status).toBe(status);
    expect(getHeader(result.http!.headers, 'x-upstream')).toBe('kept');
    expect(result.outcome.error.body).toEqual({ error: { message, type: 'invalid_request_error' } });
    // Even on a remapped fast request, error outcomes must omit usageModelKey.
    expect(Object.hasOwn(result, 'usageModelKey')).toBe(false);
    expect(usageCalls).toHaveLength(status === 429 ? 1 : 0);
    expect(fetchPurposes).toEqual(status === 429 ? [undefined, { purpose: 'auxiliary' }] : [undefined]);
  });
});

for (const protocol of ['chat', 'responses'] as const) test.each([
  ['kimi-k3.1-pro', 'fast', 'k3.1-pro-highspeed', 'priority', true],
  ['kimi-k3', 'priority', 'k3', 'default', false],
  ['kimi-k3.1-pro', 'future-tier', 'k3.1-pro', 'future-tier', false],
])(`${protocol} selects %s at requested tier %s using raw id %s and reports %s`, async (publicId, requestedTier, rawId, servedTier, remapped) => {
  await withMockedFetch(async request => {
    if (request.url.endsWith('/models')) return Response.json({ data: speedCatalog() });
    const body = await request.json() as Record<string, unknown>;
    expect(body).toMatchObject({ model: rawId, vendor_extension: 'kept' });
    expect(body.service_tier).toBe(servedTier);
    expect(request.url).toBe(`https://api.kimi.com/coding/v1/${protocol === 'chat' ? 'chat/completions' : 'responses'}`);
    const data = protocol === 'chat'
      ? `data: ${JSON.stringify({ id: 'turn', object: 'chat.completion.chunk', created: 1, model: rawId, choices: [], usage: { prompt_tokens: 1, completion_tokens: 1 }, service_tier: body.service_tier === 'future-tier' ? 'future-tier' : 'default' })}\n\ndata: [DONE]\n\n`
      : ['response.created', 'response.in_progress', 'response.completed'].map(type => `event: ${type}\ndata: ${JSON.stringify({ type, response: { id: 'turn', object: 'response', status: type === 'response.completed' ? 'completed' : 'in_progress', output: [], model: rawId, service_tier: body.service_tier === 'future-tier' ? 'future-tier' : 'default' } })}\n\n`).join('');
    return new Response(data, { headers: { 'content-type': 'text/event-stream', 'x-upstream': 'kept' } });
  }, async () => {
    const model = (await kimiCodeUpstreamPlugin.getModels(record(), { fetcher: testFetcher, repo: stubUpstreamRuntimeRepo() })).find(m => m.id === publicId)!;
    const common = { model: publicId, service_tier: requestedTier, vendor_extension: 'kept' };
    const { result, collected } = protocol === 'chat'
      ? await runKimiOp('openaiChatCompletions', model, { ...common, messages: [] })
      : await runKimiOp('openaiResponses', model, { ...common, input: [] } as never);
    if (remapped) expect(result.usageModelKey).toBe(rawId);
    else expect(Object.hasOwn(result, 'usageModelKey')).toBe(false);
    expect(result.outcome.kind).toBe('stream');
    expect(getHeader(result.http!.headers, 'x-upstream')).toBe('kept');
    expect(collected?.ok).toBe(true);
    expect(collected!.items.length).toBeGreaterThan(0);
    for (const event of collected!.items) {
      const resource = 'response' in event ? event.response : event;
      expect(resource).toMatchObject({ model: rawId, service_tier: servedTier });
      if (servedTier === 'priority') {
        expect(priceRequest(model.pricing!, { serviceTier: servedTier }).rates?.input_tokens).toBe(publicId === 'kimi-k3.1-pro' ? '0.000004' : '0.0000019');
      }
    }
  });
});

test.each([
  ['kimi-k3.1-pro', 'fast', 'k3.1-pro-highspeed', true],
  ['kimi-k3.1-pro', 'future-speed', 'k3.1-pro', false],
])('Anthropic selects %s at speed %s using %s and stamps the requested known speed', async (publicId, speed, rawId, remapped) => {
  await withMockedFetch(async request => {
    if (request.url.endsWith('/models')) return Response.json({ data: speedCatalog() });
    const body = await request.json() as Record<string, unknown>;
    expect(body).toMatchObject({ model: rawId, vendor_extension: 'kept' });
    if (speed === 'future-speed') expect(body.speed).toBe(speed);
    else expect(body).not.toHaveProperty('speed');
    return new Response(frames.messages, { headers: { 'content-type': 'text/event-stream' } });
  }, async () => {
    const model = (await kimiCodeUpstreamPlugin.getModels(record(), { fetcher: testFetcher, repo: stubUpstreamRuntimeRepo() })).find(m => m.id === publicId)!;
    const { result, collected } = await runKimiOp('anthropicMessages', model, {
      body: { model: publicId, speed, max_tokens: 64, messages: [], vendor_extension: 'kept' } as never,
      anthropicBeta: [],
    });
    if (remapped) expect(result.usageModelKey).toBe(rawId);
    else expect(Object.hasOwn(result, 'usageModelKey')).toBe(false);
    expect(result.outcome.kind).toBe('stream');
    expect(collected?.ok).toBe(true);
    const start = collected!.items.find(event => event.type === 'message_start');
    if (start?.type !== 'message_start') throw new Error('Expected message_start');
    if (speed === 'future-speed') expect(start.message.usage).not.toHaveProperty('speed');
    else expect(start.message.usage.speed).toBe(speed);
    if (speed === 'fast') {
      expect(priceRequest(model.pricing!, { serviceTier: start.message.usage.speed }).rates?.input_tokens).toBe('0.000004');
    }
    expect(collected!.items.some(event => event.type === 'message_stop')).toBe(true);
  });
});

test('Anthropic refuses fast on a standard-only model before issuing any inference request', async () => {
  let requests = 0;
  await withMockedFetch(request => {
    requests++;
    expect(request.url).toBe('https://api.kimi.com/coding/v1/models');
    return Response.json({ data: speedCatalog() });
  }, async () => {
    const model = (await kimiCodeUpstreamPlugin.getModels(record(), { fetcher: testFetcher, repo: stubUpstreamRuntimeRepo() })).find(m => m.id === 'kimi-k3')!;
    const { result } = await runKimiOp('anthropicMessages', model, {
      body: { model: 'kimi-k3', speed: 'fast', max_tokens: 64, messages: [] },
      anthropicBeta: [],
    });
    expect(result.http).toBeNull();
    expect(result.outcome.kind).toBe('error');
    if (result.outcome.kind !== 'error') throw new Error('Expected unsupported speed error');
    expect(result.outcome.error.source).toBe('local');
    expect(result.outcome.error.status).toBe(400);
    expect(result.outcome.error.body).toMatchObject({ type: 'error', error: { type: 'invalid_request_error' } });
    expect(Object.hasOwn(result, 'usageModelKey')).toBe(false);
    expect(requests).toBe(1);
  });
});

for (const protocol of ['chat', 'responses', 'messages'] as const) test(`${protocol} sends the catalog fast id for a matching opaque family, never the derived id`, async () => {
  await withMockedFetch(async request => {
    if (request.url.endsWith('/models')) return Response.json({
      data: [
        rawModel({ id: 'kimi-for-coding', display_name: 'K9.9 Code' }),
        rawModel({ id: 'kimi-for-coding-highspeed', display_name: 'K9.9 Code Highspeed' }),
      ],
    });
    expect(await request.json()).toMatchObject({ model: 'kimi-for-coding-highspeed' });
    return new Response(frames[protocol], { headers: { 'content-type': 'text/event-stream' } });
  }, async () => {
    const [model] = await kimiCodeUpstreamPlugin.getModels(record(), { fetcher: testFetcher, repo: stubUpstreamRuntimeRepo() });
    expect(model?.id).toBe('kimi-k9.9-code');
    const { result, collected } = protocol === 'chat'
      ? await runKimiOp('openaiChatCompletions', model!, { model: model!.id, service_tier: 'fast', messages: [] })
      : protocol === 'responses'
        ? await runKimiOp('openaiResponses', model!, { model: model!.id, service_tier: 'priority', input: [] })
        : await runKimiOp('anthropicMessages', model!, { body: { model: model!.id, speed: 'fast', max_tokens: 64, messages: [] }, anthropicBeta: [] });
    expect(result.usageModelKey).toBe('kimi-for-coding-highspeed');
    expect(result.outcome.kind).toBe('stream');
    expect(collected?.ok).toBe(true);
  });
});

for (const protocol of ['chat', 'messages'] as const) test(`${protocol} refuses the fast-only family under a standard speed selector`, async () => {
  let requests = 0;
  await withMockedFetch(request => {
    requests++;
    expect(request.url).toBe('https://api.kimi.com/coding/v1/models');
    return Response.json({ data: speedCatalog() });
  }, async () => {
    const model = (await kimiCodeUpstreamPlugin.getModels(record(), { fetcher: testFetcher, repo: stubUpstreamRuntimeRepo() })).find(m => m.id === 'kimi-k2.7-code')!;
    const { result } = protocol === 'chat'
      ? await runKimiOp('openaiChatCompletions', model, { model: model.id, service_tier: 'standard', messages: [] })
      : await runKimiOp('anthropicMessages', model, { body: { model: model.id, speed: 'standard', max_tokens: 64, messages: [] }, anthropicBeta: [] });
    expect(result.http).toBeNull();
    expect(result.outcome.kind).toBe('error');
    if (result.outcome.kind !== 'error') throw new Error('Expected fast-only model error');
    expect(result.outcome.error.source).toBe('local');
    expect(result.outcome.error.status).toBe(400);
    expect(result.outcome.error.body).toMatchObject({
      ...(protocol === 'messages' ? { type: 'error' } : {}),
      error: { type: 'invalid_request_error' },
    });
    expect(Object.hasOwn(result, 'usageModelKey')).toBe(false);
    expect(requests).toBe(1);
  });
});

for (const speed of ['standard', 'fast'] as const) test(`count_tokens selects the fast-only lane only for explicit fast (${speed}) and never emits usageModelKey`, async () => {
  let counts = 0;
  await withMockedFetch(async request => {
    if (request.url.endsWith('/models')) return Response.json({ data: speedCatalog() });
    counts++;
    expect(request.url).toBe('https://api.kimi.com/coding/v1/messages/count_tokens');
    expect(await request.json()).toMatchObject({ model: 'kimi-for-coding-highspeed' });
    return Response.json({ input_tokens: 7 });
  }, async () => {
    const model = (await kimiCodeUpstreamPlugin.getModels(record(), { fetcher: testFetcher, repo: stubUpstreamRuntimeRepo() })).find(m => m.id === 'kimi-k2.7-code')!;
    const { result } = await runKimiOp('anthropicMessagesCountTokens', model, {
      body: { model: model.id, messages: [], max_tokens: 1, speed },
      anthropicBeta: [],
    });
    expect(Object.hasOwn(result, 'usageModelKey')).toBe(false);
    if (speed === 'fast') {
      expect(result.http?.status).toBe(200);
      expect(result.outcome).toEqual({ kind: 'result', value: { input_tokens: 7 } });
      expect(counts).toBe(1);
    } else {
      expect(result.http).toBeNull();
      expect(result.outcome.kind).toBe('error');
      if (result.outcome.kind === 'error') expect(result.outcome.error.status).toBe(400);
      expect(counts).toBe(0);
    }
  });
});

test('speed stream decoder propagates wire SSE errors as terminal Err items without panicking', async () => {
  await withMockedFetch(request => {
    if (request.url.endsWith('/models')) return Response.json({ data: speedCatalog() });
    return new Response(
      'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"busy"}}\n\n',
      { headers: { 'content-type': 'text/event-stream' } },
    );
  }, async () => {
    const model = (await kimiCodeUpstreamPlugin.getModels(record(), { fetcher: testFetcher, repo: stubUpstreamRuntimeRepo() })).find(m => m.id === 'kimi-k3.1-pro')!;
    const { result, collected } = await runKimiOp('anthropicMessages', model, {
      body: { model: model.id, speed: 'fast', max_tokens: 64, messages: [] },
      anthropicBeta: [],
    });
    expect(result.outcome.kind).toBe('stream');
    expect(collected?.ok).toBe(false);
    if (collected === null || collected.ok) throw new Error('Expected wire protocol Err');
    expect(collected.error.kind).toBe('protocol');
  });
});
