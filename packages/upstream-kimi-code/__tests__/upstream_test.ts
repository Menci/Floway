import { expect, test } from 'vitest';

import { config, rawModel, recentState, record, speedCatalog } from './fixtures.ts';
import { kimiCodeUpstreamPlugin } from '../src/index.ts';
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
  upstreamEntrySlots,
  upstreamExitSlots,
  upstreamOperationFacts,
  type UpstreamModel,
  type UpstreamOperation,
  type UpstreamPayload,
  type UpstreamPipeline,
  type UpstreamRecord,
  type UpstreamRuntimeRepo,
} from '@floway-dev/upstream';

const frames = {
  chat: 'data: {"id":"turn","object":"chat.completion.chunk","created":1,"model":"kimi-for-coding","choices":[{"index":0,"delta":{"content":"PONG"},"finish_reason":null}]}\n\ndata: [DONE]\n\n',
  responses: 'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","item_id":"msg","output_index":0,"content_index":0,"delta":"PONG"}\n\nevent: response.completed\ndata: {"type":"response.completed","response":{"id":"turn","object":"response","status":"completed","model":"kimi-for-coding","output":[]}}\n\n',
  messages: 'event: message_start\ndata: {"type":"message_start","message":{"id":"turn","type":"message","role":"assistant","model":"kimi-for-coding","content":[],"usage":{"input_tokens":1,"output_tokens":0}}}\n\nevent: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"PONG"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n',
};

const getModels = (upstream: UpstreamRecord) =>
  kimiCodeUpstreamPlugin.getModels(upstream, {
    fetcher: testFetcher,
    repo: stubUpstreamRuntimeRepo(),
  });

const mountUpstreamEntry = <Op extends UpstreamOperation>(op: Op, pipeline: UpstreamPipeline<Op>) => {
  const space = upstreamOperationFacts<Op>();
  const dispatch = space.defineStage({
    name: `test-mount:${op}`,
    request: { needs: upstreamEntrySlots<Op>() },
    into: { upstream: { response: { needs: upstreamExitSlots<Op>() } } },
    execute: async (facts, scope) => await scope.into.upstream(facts),
  });
  return asEntry(space.compose(`test-entry:${op}`, {
    entry: upstreamEntrySlots<Op>(),
    exit: upstreamExitSlots<Op>(),
    stages: [],
    ending: dispatch,
    targets: { upstream: pipeline },
  }));
};

const runKimiOp = async <Op extends UpstreamOperation>(
  op: Op,
  upstream: UpstreamRecord,
  model: UpstreamModel,
  payload: UpstreamPayload<Op>,
  repo: UpstreamRuntimeRepo = stubUpstreamRuntimeRepo(),
) => {
  const pipeline = kimiCodeUpstreamPlugin.pipelines[op];
  if (pipeline === undefined) throw new Error(`Missing pipeline for ${op}`);
  const entry = mountUpstreamEntry(op, pipeline);
  const { host, settle, errors } = createTestHostScope();
  const call = host.run(entry, {
    'http.headers': [],
    upstream: toUpstreamSnapshot(upstream),
    model,
    payload,
  }, {
    services: stubUpstreamServices({
      repo,
      fetcher: async () => testFetcher,
    }),
  });
  const result = await call;
  const collected = result.outcome.kind === 'stream'
    ? await collectManagedStream(host, result.outcome.stream)
    : null;
  host.abort(call).discard();
  host.close();
  await settle();
  return { result, collected, errors };
};

for (const protocol of ['chat', 'responses', 'messages'] as const) test(`${protocol} forwards request fields and consumes native SSE events`, async () => {
  const upstream = record();
  let captured: Record<string, unknown> | null = null;
  await withMockedFetch(async request => {
    if (request.url.endsWith('/models')) return Response.json({ data: [rawModel({ id: 'kimi-for-coding', display_name: 'K9.9 Preview' })] });
    const path = protocol === 'chat' ? '/chat/completions' : protocol === 'responses' ? '/responses' : '/messages';
    expect(request.url).toBe(`https://api.kimi.com/coding/v1${path}`);
    expect(request.method).toBe('POST');
    expect(request.headers.get('authorization')).toBe(`Bearer ${config.apiKey}`);
    expect(request.headers.get('anthropic-beta')).toBe(protocol === 'messages' ? 'future-beta' : null);
    captured = await request.json() as Record<string, unknown>;
    return new Response(frames[protocol], { headers: { 'content-type': 'text/event-stream', 'x-upstream': 'kept' } });
  }, async () => {
    const [model] = await getModels(upstream);
    expect(model?.id).toBe('kimi-k9.9-preview');
    expect(model?.upstreamModelId).toBe('kimi-for-coding');
    expect(model?.upstreamData).toEqual({ standardModelId: 'kimi-for-coding' });
    const extra = { thinking: { type: 'disabled' as const }, vendor_extension: { arbitrary: 'kept' } };
    const { result, collected } = protocol === 'chat'
      ? await runKimiOp('openaiChatCompletions', upstream, model!, { ...extra, model: 'kimi-k9.9-preview', messages: [{ role: 'user', content: 'hello' }] })
      : protocol === 'responses'
        ? await runKimiOp('openaiResponses', upstream, model!, { ...extra, model: 'kimi-k9.9-preview', input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] }] })
        : await runKimiOp('anthropicMessages', upstream, model!, {
            body: { ...extra, model: 'kimi-k9.9-preview', max_tokens: 64, messages: [{ role: 'user', content: 'hello' }] },
            anthropicBeta: ['future-beta'],
          });
    expect(captured).toMatchObject({ ...extra, model: 'kimi-for-coding', stream: true });
    expect(result.usageModelKey).toBeUndefined();
    expect(result.outcome.kind).toBe('stream');
    expect(getHeader(result.http?.headers ?? [], 'x-upstream')).toBe('kept');
    expect(collected?.ok).toBe(true);
    expect(JSON.stringify(collected?.items)).toContain('PONG');
    expect(JSON.stringify(collected?.items)).toContain('"model":"kimi-for-coding"');
  });
});

test.each([400, 429])('Kimi Code preserves upstream status %i, headers and body and forces usage probe on 429', async status => {
  const upstream = record();
  let usageRequests = 0;
  const repo: UpstreamRuntimeRepo = {
    recordUpstreamMetric: async () => {},
    upstreams: {
      getById: async () => ({ ...record({ state: recentState() }), version: 1 }),
      saveState: async () => {},
    },
  };
  const message = 'K3.1 Pro does not support disabled thinking mode';
  await withMockedFetch(request => {
    if (request.url.endsWith('/models')) return Response.json({ data: [rawModel({ id: 'k3.1-pro' })] });
    if (request.url.endsWith('/usages')) {
      usageRequests++;
      return Response.json({ usages: {} }, { status: 503 });
    }
    return Response.json({ error: { message, type: 'invalid_request_error' } }, { status, headers: { 'x-upstream': 'kept' } });
  }, async () => {
    const [model] = await getModels(upstream);
    const { result, errors } = await runKimiOp(
      'openaiChatCompletions',
      upstream,
      model!,
      { model: 'kimi-k3.1-pro', messages: [], thinking: { type: 'disabled' } } as UpstreamPayload<'openaiChatCompletions'>,
      repo,
    );
    expect(result.outcome.kind).toBe('error');
    if (result.outcome.kind !== 'error') throw new Error('Expected upstream failure');
    expect(result.http?.status).toBe(status);
    expect(result.outcome.error.source).toBe('upstream');
    expect(result.outcome.error.status).toBe(status);
    expect(getHeader(result.outcome.error.headers ?? [], 'x-upstream')).toBe('kept');
    expect(result.outcome.error.body).toEqual({ error: { message, type: 'invalid_request_error' } });
    expect(result.usageModelKey).toBeUndefined();
    expect(usageRequests).toBe(status === 429 ? 1 : 0);
    // Detached 503 probe failure routes through waitUntil background errors (no silent swallowing).
    expect(errors).toHaveLength(status === 429 ? 1 : 0);
  });
});

for (const protocol of ['chat', 'responses'] as const) test.each([
  ['kimi-k3.1-pro', 'fast', 'k3.1-pro-highspeed', 'priority'],
  ['kimi-k3', 'priority', 'k3', 'default'],
  ['kimi-k3.1-pro', 'future-tier', 'k3.1-pro', 'future-tier'],
])(`${protocol} selects %s at requested tier %s using raw id %s and reports %s`, async (publicId, requestedTier, rawId, servedTier) => {
  const upstream = record();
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
    const model = (await getModels(upstream)).find(model => model.id === publicId)!;
    const common = { model: publicId, service_tier: requestedTier, vendor_extension: 'kept' };
    const { result, collected } = protocol === 'chat'
      ? await runKimiOp('openaiChatCompletions', upstream, model, { ...common, messages: [] })
      : await runKimiOp('openaiResponses', upstream, model, { ...common, input: [] });
    expect(result.usageModelKey).toBe(rawId === model.upstreamModelId ? undefined : rawId);
    expect(result.outcome.kind).toBe('stream');
    expect(getHeader(result.http?.headers ?? [], 'x-upstream')).toBe('kept');
    expect(collected?.ok).toBe(true);
    const events = collected?.items ?? [];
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

test.each([
  ['kimi-k3.1-pro', 'fast', 'k3.1-pro-highspeed'],
  ['kimi-k3.1-pro', 'future-speed', 'k3.1-pro'],
])('Anthropic selects %s at speed %s using %s and stamps the requested known speed', async (publicId, speed, rawId) => {
  const upstream = record();
  await withMockedFetch(async request => {
    if (request.url.endsWith('/models')) return Response.json({ data: speedCatalog() });
    const body = await request.json() as Record<string, unknown>;
    expect(body).toMatchObject({ model: rawId, vendor_extension: 'kept' });
    if (speed === 'future-speed') expect(body.speed).toBe(speed);
    else expect(body).not.toHaveProperty('speed');
    return new Response(frames.messages, { headers: { 'content-type': 'text/event-stream' } });
  }, async () => {
    const model = (await getModels(upstream)).find(model => model.id === publicId)!;
    const { result, collected } = await runKimiOp('anthropicMessages', upstream, model, {
      body: { model: publicId, speed, max_tokens: 64, messages: [], vendor_extension: 'kept' } as UpstreamPayload<'anthropicMessages'>['body'],
      anthropicBeta: [],
    });
    expect(result.usageModelKey).toBe(rawId === model.upstreamModelId ? undefined : rawId);
    expect(result.outcome.kind).toBe('stream');
    expect(collected?.ok).toBe(true);
    const events = collected?.items ?? [];
    const start = events.find(event => event.type === 'message_start');
    if (start?.type !== 'message_start') throw new Error('Expected message_start');
    if (speed === 'future-speed') expect(start.message.usage).not.toHaveProperty('speed');
    else expect(start.message.usage.speed).toBe(speed);
    if (speed === 'fast') {
      expect(priceRequest(model.pricing!, { serviceTier: start.message.usage.speed }).rates?.input_tokens).toBe(publicId === 'kimi-k3.1-pro' ? '0.000004' : '0.0000019');
    }
    expect(events.some(event => event.type === 'message_stop')).toBe(true);
  });
});

test('Anthropic refuses fast on a standard-only model before issuing any inference request', async () => {
  const publicId = 'kimi-k3';
  const upstream = record();
  let requests = 0;
  await withMockedFetch(request => {
    requests++;
    expect(request.url).toBe('https://api.kimi.com/coding/v1/models');
    return Response.json({ data: speedCatalog() });
  }, async () => {
    const model = (await getModels(upstream)).find(model => model.id === publicId)!;
    const { result } = await runKimiOp('anthropicMessages', upstream, model, {
      body: { model: publicId, speed: 'fast', max_tokens: 64, messages: [] },
      anthropicBeta: [],
    });
    expect(result.outcome.kind).toBe('error');
    if (result.outcome.kind !== 'error') throw new Error('Expected unsupported speed error');
    expect(result.http).toBeNull();
    expect(result.usageModelKey).toBeUndefined();
    expect(result.outcome.error.source).toBe('local');
    expect(result.outcome.error.status).toBe(400);
    expect(result.outcome.error.body).toMatchObject({ type: 'error', error: { type: 'invalid_request_error' } });
    expect(requests).toBe(1);
  });
});

for (const protocol of ['chat', 'responses', 'messages'] as const) test(`${protocol} sends the catalog fast id for a matching opaque family, never the derived id`, async () => {
  const upstream = record();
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
    const [model] = await getModels(upstream);
    expect(model?.id).toBe('kimi-k9.9-code');
    const { result, collected } = protocol === 'chat'
      ? await runKimiOp('openaiChatCompletions', upstream, model!, { model: 'kimi-k9.9-code', service_tier: 'fast', messages: [] })
      : protocol === 'responses'
        ? await runKimiOp('openaiResponses', upstream, model!, { model: 'kimi-k9.9-code', service_tier: 'priority', input: [] })
        : await runKimiOp('anthropicMessages', upstream, model!, {
            body: { model: 'kimi-k9.9-code', speed: 'fast', max_tokens: 64, messages: [] },
            anthropicBeta: [],
          });
    expect(result.usageModelKey).toBe('kimi-for-coding-highspeed');
    expect(result.outcome.kind).toBe('stream');
    expect(collected?.ok).toBe(true);
  });
});

for (const protocol of ['chat', 'messages'] as const) test(`${protocol} refuses the fast-only family under a standard speed selector`, async () => {
  const upstream = record();
  let requests = 0;
  await withMockedFetch(request => {
    requests++;
    expect(request.url).toBe('https://api.kimi.com/coding/v1/models');
    return Response.json({ data: speedCatalog() });
  }, async () => {
    const model = (await getModels(upstream)).find(model => model.id === 'kimi-k2.7-code')!;
    const { result } = protocol === 'chat'
      ? await runKimiOp('openaiChatCompletions', upstream, model, { model: 'kimi-k2.7-code', service_tier: 'standard', messages: [] })
      : await runKimiOp('anthropicMessages', upstream, model, {
          body: { model: 'kimi-k2.7-code', speed: 'standard', max_tokens: 64, messages: [] },
          anthropicBeta: [],
        });
    expect(result.outcome.kind).toBe('error');
    if (result.outcome.kind !== 'error') throw new Error('Expected fast-only model error');
    expect(result.http).toBeNull();
    expect(result.usageModelKey).toBeUndefined();
    expect(result.outcome.error.source).toBe('local');
    expect(result.outcome.error.status).toBe(400);
    expect(result.outcome.error.body).toMatchObject({
      ...(protocol === 'messages' ? { type: 'error' } : {}),
      error: { type: 'invalid_request_error' },
    });
    expect(requests).toBe(1);
  });
});

for (const speed of ['standard', 'fast'] as const) test(`count_tokens selects the fast-only lane only for explicit fast (${speed})`, async () => {
  const upstream = record();
  let counts = 0;
  await withMockedFetch(async request => {
    if (request.url.endsWith('/models')) return Response.json({ data: speedCatalog() });
    counts++;
    expect(request.url).toBe('https://api.kimi.com/coding/v1/messages/count_tokens');
    expect(await request.json()).toMatchObject({ model: 'kimi-for-coding-highspeed' });
    return Response.json({ input_tokens: 7 });
  }, async () => {
    const model = (await getModels(upstream)).find(model => model.id === 'kimi-k2.7-code')!;
    const { result } = await runKimiOp('anthropicMessagesCountTokens', upstream, model, {
      body: { model: 'kimi-k2.7-code', messages: [], max_tokens: 1, speed },
      anthropicBeta: [],
    });
    expect(result.usageModelKey).toBeUndefined();
    if (speed === 'fast') {
      expect(result.http?.status).toBe(200);
      expect(result.outcome).toEqual({ kind: 'result', value: { input_tokens: 7 } });
    } else {
      expect(result.http).toBeNull();
      expect(result.outcome.kind).toBe('error');
      if (result.outcome.kind !== 'error') throw new Error('Expected local error');
      expect(result.outcome.error.status).toBe(400);
    }
    expect(counts).toBe(speed === 'fast' ? 1 : 0);
  });
});
