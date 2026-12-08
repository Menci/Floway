import { expect, test } from 'vitest';

import { config, profile, rawModel, recentState, record, speedCatalog, usage } from './fixtures.ts';
import { kimiCodeUpstreamPlugin } from '../src/index.ts';
import { readKimiCodeUpstreamState } from '../src/state.ts';
import { compile, createHostScope, getHeader, type HttpHeaders, type Result, type Stream } from '@floway-dev/pipeline';
import { priceRequest } from '@floway-dev/protocols/common';
import { stubUpstreamRuntimeRepo, stubUpstreamServices, testFetcher, withMockedFetch } from '@floway-dev/test-utils';
import {
  toUpstreamSnapshot,
  type UpstreamModel,
  type UpstreamOp,
  type UpstreamPipelineResponse,
  type UpstreamRecord,
  type UpstreamRequestPayload,
  type UpstreamRuntimeRepo,
  type UpstreamStreamError,
  type UpstreamStreamEvent,
} from '@floway-dev/upstream';

const textDecoder = new TextDecoder();

const frames = {
  chat: 'data: {"id":"turn","object":"chat.completion.chunk","created":1,"model":"kimi-for-coding","choices":[{"index":0,"delta":{"content":"PONG"},"finish_reason":null}]}\n\ndata: [DONE]\n\n',
  responses: 'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","item_id":"msg","output_index":0,"content_index":0,"delta":"PONG"}\n\nevent: response.completed\ndata: {"type":"response.completed","response":{"id":"turn","object":"response","status":"completed","model":"kimi-for-coding","output":[]}}\n\n',
  messages: 'event: message_start\ndata: {"type":"message_start","message":{"id":"turn","type":"message","role":"assistant","model":"kimi-for-coding","content":[],"usage":{"input_tokens":1,"output_tokens":0}}}\n\nevent: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"PONG"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n',
};

const runPipeline = async <Op extends UpstreamOp>(
  op: Op,
  upstreamRecord: UpstreamRecord,
  model: UpstreamModel,
  payload: UpstreamRequestPayload<Op>,
  options: {
    readonly headers?: HttpHeaders;
    readonly repo?: UpstreamRuntimeRepo;
  } = {},
): Promise<{
  readonly response: UpstreamPipelineResponse<Op>;
  readonly events: readonly Result<UpstreamStreamEvent<Op>, UpstreamStreamError>[];
  readonly backgroundCount: number;
}> => {
  const pipeline = kimiCodeUpstreamPlugin.pipelines[op];
  if (pipeline === undefined) throw new Error(`Missing Kimi Code pipeline for ${op}`);
  const compiled = compile(pipeline);
  const bgTasks: Promise<unknown>[] = [];
  const controller = new AbortController();
  const host = createHostScope({
    signal: controller.signal,
    waitUntil: promise => { bgTasks.push(promise); },
  });
  const services = stubUpstreamServices({
    fetcher: () => testFetcher,
    repo: options.repo ?? stubUpstreamRuntimeRepo(),
  });
  const call = host.run(compiled, {
    'http.headers': options.headers ?? [],
    upstream: toUpstreamSnapshot(upstreamRecord),
    model,
    payload,
  }, services);
  const events: Result<UpstreamStreamEvent<Op>, UpstreamStreamError>[] = [];
  let response!: UpstreamPipelineResponse<Op>;
  try {
    response = await call;
    if (response.outcome.kind === 'stream') {
      const stream = response.outcome.stream as Stream<UpstreamStreamEvent<Op>, UpstreamStreamError>;
      for await (const item of host.open(stream)) events.push(item);
    }
  } finally {
    host.cancel(call);
    host.close();
  }
  await Promise.allSettled(bgTasks);
  return { response, events, backgroundCount: bgTasks.length };
};

const createStatefulRepo = (initialState: unknown) => {
  let state = initialState;
  const repo: UpstreamRuntimeRepo = {
    recordUpstreamMetric: async () => {},
    upstreams: {
      getById: async () => ({ ...record({ state }), version: 1 }),
      saveState: async (_id, mutate) => { state = mutate(state, 1); },
    },
  };
  return { repo, read: () => readKimiCodeUpstreamState(state) };
};

for (const protocol of ['chat', 'responses', 'messages'] as const) {
  test(`${protocol} forwards request fields, builds fresh outbound headers, and consumes native SSE events`, async () => {
    const rec = record();
    let captured: Record<string, unknown> | null = null;
    await withMockedFetch(async request => {
      if (request.url.endsWith('/models')) return Response.json({ data: [rawModel({ id: 'kimi-for-coding', display_name: 'K9.9 Preview' })] });
      const path = protocol === 'chat' ? '/chat/completions' : protocol === 'responses' ? '/responses' : '/messages';
      expect(request.url).toBe(`https://api.kimi.com/coding/v1${path}`);
      expect(request.method).toBe('POST');
      expect(request.headers.get('authorization')).toBe(`Bearer ${config.apiKey}`);
      expect(request.headers.get('x-client-leak')).toBeNull();
      expect(request.headers.get('anthropic-beta')).toBe(protocol === 'messages' ? 'future-beta' : null);
      captured = await request.json() as Record<string, unknown>;
      return new Response(frames[protocol], { headers: { 'content-type': 'text/event-stream', 'x-upstream': 'kept' } });
    }, async () => {
      const [model] = await kimiCodeUpstreamPlugin.getModels(rec, { fetcher: testFetcher, repo: stubUpstreamRuntimeRepo() });
      expect(model.id).toBe('kimi-k9.9-preview');
      expect(model.upstreamModelId).toBe('kimi-for-coding');
      expect(model.upstreamData).toEqual({ standardModelId: 'kimi-for-coding' });

      const payload = { thinking: { type: 'disabled' as const }, vendor_extension: { arbitrary: 'kept' } };
      const inboundHeaders: HttpHeaders = [['x-client-leak', 'must-not-forward']];
      const run = protocol === 'chat'
        ? await runPipeline('openaiChatCompletions', rec, model, { ...payload, model: model.id, messages: [{ role: 'user', content: 'hello' }] }, { headers: inboundHeaders })
        : protocol === 'responses'
          ? await runPipeline('openaiResponses', rec, model, { ...payload, model: model.id, input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] }] }, { headers: inboundHeaders })
          : await runPipeline('anthropicMessages', rec, model, { body: { ...payload, model: model.id, max_tokens: 64, messages: [{ role: 'user', content: 'hello' }] }, anthropicBeta: ['future-beta'] }, { headers: inboundHeaders });

      expect(captured).toMatchObject({ ...payload, model: 'kimi-for-coding', stream: true });
      // Same model key as model.upstreamModelId -> usageModelKey is omitted.
      expect(run.response.usageModelKey).toBeUndefined();
      expect(run.response.outcome.kind).toBe('stream');
      expect(getHeader(run.response.http?.headers ?? [], 'x-upstream')).toBe('kept');
      expect(run.events.every(item => item.ok)).toBe(true);
      const values = run.events.map(item => (item.ok ? item.value : null));
      expect(JSON.stringify(values)).toContain('PONG');
      expect(JSON.stringify(values)).toContain('"model":"kimi-for-coding"');
    });
  });
}

test.each([400, 429])('Kimi Code preserves upstream status %i, headers and body and detaches active usage refresh only when due or forced', async status => {
  const rec = record();
  const stateRepo = createStatefulRepo(recentState());
  const probeUrls: string[] = [];
  const message = 'K3.1 Pro does not support disabled thinking mode';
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
    const run = await runPipeline('openaiChatCompletions', rec, model, {
      model: model.id,
      messages: [],
    }, { repo: stateRepo.repo });

    expect(run.response.outcome.kind).toBe('error');
    if (run.response.outcome.kind !== 'error') throw new Error('Expected upstream failure');
    expect(run.response.usageModelKey).toBeUndefined();
    expect(run.response.http?.status).toBe(status);
    expect(run.response.outcome.error.status).toBe(status);
    expect(run.response.outcome.error.source).toBe('upstream');
    expect(getHeader(run.response.outcome.error.headers ?? [], 'x-upstream')).toBe('kept');
    expect(JSON.parse(textDecoder.decode(run.response.outcome.error.body ?? new Uint8Array(0)))).toEqual({
      error: { message, type: 'invalid_request_error' },
    });
    expect(probeUrls).toEqual(status === 429 ? ['https://api.kimi.com/coding/v1/usages'] : []);
  });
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
      const common = { model: model.id, service_tier: requestedTier, vendor_extension: 'kept' };
      const run = protocol === 'chat'
        ? await runPipeline('openaiChatCompletions', rec, model, { ...common, messages: [] })
        : await runPipeline('openaiResponses', rec, model, { ...common, input: [] });

      expect(run.response.usageModelKey).toBe(rawId === model.upstreamModelId ? undefined : rawId);
      expect(run.response.outcome.kind).toBe('stream');
      expect(getHeader(run.response.http?.headers ?? [], 'x-upstream')).toBe('kept');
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
    const run = await runPipeline('anthropicMessages', rec, model, {
      body: { model: model.id, speed, max_tokens: 64, messages: [], vendor_extension: 'kept' } as unknown as UpstreamRequestPayload<'anthropicMessages'>['body'],
      anthropicBeta: [],
    });
    expect(run.response.usageModelKey).toBe(rawId === model.upstreamModelId ? undefined : rawId);
    expect(run.response.outcome.kind).toBe('stream');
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

test('Anthropic refuses fast on a standard-only model before issuing any inference request', async () => {
  const rec = record();
  let requests = 0;
  await withMockedFetch(request => {
    requests++;
    expect(request.url).toBe('https://api.kimi.com/coding/v1/models');
    return Response.json({ data: speedCatalog() });
  }, async () => {
    const model = (await kimiCodeUpstreamPlugin.getModels(rec, { fetcher: testFetcher, repo: stubUpstreamRuntimeRepo() })).find(m => m.id === 'kimi-k3')!;
    const run = await runPipeline('anthropicMessages', rec, model, {
      body: { model: model.id, speed: 'fast', max_tokens: 64, messages: [] },
      anthropicBeta: [],
    });
    expect(run.response.http).toBeNull();
    expect(run.response.usageModelKey).toBeUndefined();
    expect(run.response.outcome.kind).toBe('error');
    if (run.response.outcome.kind !== 'error') throw new Error('Expected unsupported speed error');
    expect(run.response.outcome.error.source).toBe('local');
    expect(run.response.outcome.error.status).toBe(400);
    expect(JSON.parse(textDecoder.decode(run.response.outcome.error.body ?? new Uint8Array(0)))).toMatchObject({
      type: 'error',
      error: { type: 'invalid_request_error' },
    });
    expect(requests).toBe(1);
  });
});

for (const protocol of ['chat', 'responses', 'messages'] as const) {
  test(`${protocol} sends the catalog fast id for a matching opaque family and emits usageModelKey`, async () => {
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
        ? await runPipeline('openaiChatCompletions', rec, model, { model: model.id, service_tier: 'fast', messages: [] })
        : protocol === 'responses'
          ? await runPipeline('openaiResponses', rec, model, { model: model.id, service_tier: 'priority', input: [] })
          : await runPipeline('anthropicMessages', rec, model, { body: { model: model.id, speed: 'fast', max_tokens: 64, messages: [] }, anthropicBeta: [] });
      expect(run.response.usageModelKey).toBe('kimi-for-coding-highspeed');
      expect(run.response.outcome.kind).toBe('stream');
      expect(run.events.every(item => item.ok)).toBe(true);
    });
  });
}

for (const protocol of ['chat', 'messages'] as const) {
  test(`${protocol} refuses the fast-only family under a standard speed selector`, async () => {
    const rec = record();
    let requests = 0;
    await withMockedFetch(request => {
      requests++;
      expect(request.url).toBe('https://api.kimi.com/coding/v1/models');
      return Response.json({ data: speedCatalog() });
    }, async () => {
      const model = (await kimiCodeUpstreamPlugin.getModels(rec, { fetcher: testFetcher, repo: stubUpstreamRuntimeRepo() })).find(m => m.id === 'kimi-k2.7-code')!;
      const run = protocol === 'chat'
        ? await runPipeline('openaiChatCompletions', rec, model, { model: model.id, service_tier: 'standard', messages: [] })
        : await runPipeline('anthropicMessages', rec, model, { body: { model: model.id, speed: 'standard', max_tokens: 64, messages: [] }, anthropicBeta: [] });
      expect(run.response.http).toBeNull();
      expect(run.response.usageModelKey).toBeUndefined();
      expect(run.response.outcome.kind).toBe('error');
      if (run.response.outcome.kind !== 'error') throw new Error('Expected fast-only model error');
      expect(run.response.outcome.error.source).toBe('local');
      expect(run.response.outcome.error.status).toBe(400);
      expect(JSON.parse(textDecoder.decode(run.response.outcome.error.body ?? new Uint8Array(0)))).toMatchObject({
        ...(protocol === 'messages' ? { type: 'error' } : {}),
        error: { type: 'invalid_request_error' },
      });
      expect(requests).toBe(1);
    });
  });
}

for (const speed of ['standard', 'fast'] as const) {
  test(`count_tokens selects the fast-only lane only for explicit fast (${speed}) and omits usageModelKey`, async () => {
    const rec = record();
    let counts = 0;
    await withMockedFetch(async request => {
      if (request.url.endsWith('/models')) return Response.json({ data: speedCatalog() });
      counts++;
      expect(request.url).toBe('https://api.kimi.com/coding/v1/messages/count_tokens');
      expect(await request.json()).toMatchObject({ model: 'kimi-for-coding-highspeed' });
      return Response.json({ input_tokens: 7 });
    }, async () => {
      const model = (await kimiCodeUpstreamPlugin.getModels(rec, { fetcher: testFetcher, repo: stubUpstreamRuntimeRepo() })).find(m => m.id === 'kimi-k2.7-code')!;
      const run = await runPipeline('anthropicMessagesCountTokens', rec, model, {
        body: { model: model.id, messages: [], max_tokens: 1, speed },
        anthropicBeta: [],
      });
      expect(run.response.usageModelKey).toBeUndefined();
      if (speed === 'fast') {
        expect(run.response.http?.status).toBe(200);
        expect(run.response.outcome).toEqual({ kind: 'result', value: { input_tokens: 7 } });
      } else {
        expect(run.response.http).toBeNull();
        expect(run.response.outcome.kind).toBe('error');
        if (run.response.outcome.kind === 'error') expect(run.response.outcome.error.status).toBe(400);
      }
      expect(counts).toBe(speed === 'fast' ? 1 : 0);
    });
  });
}

test('chat completions stream completeness honors payload.n expectedChoices', async () => {
  const rec = record();
  const incompleteForTwoChoices = 'data: {"id":"turn","object":"chat.completion.chunk","created":1,"model":"kimi-for-coding","choices":[{"index":0,"delta":{"content":"only-0"},"finish_reason":"stop"}]}\n\n';
  await withMockedFetch(request => {
    if (request.url.endsWith('/models')) return Response.json({ data: [rawModel({ id: 'kimi-for-coding', display_name: 'K9.9 Preview' })] });
    return new Response(incompleteForTwoChoices, { headers: { 'content-type': 'text/event-stream' } });
  }, async () => {
    const [model] = await kimiCodeUpstreamPlugin.getModels(rec, { fetcher: testFetcher, repo: stubUpstreamRuntimeRepo() });
    const run = await runPipeline('openaiChatCompletions', rec, model, {
      model: model.id,
      messages: [{ role: 'user', content: 'hi' }],
      n: 2,
    });
    expect(run.response.outcome.kind).toBe('stream');
    const last = run.events.at(-1);
    expect(last?.ok).toBe(false);
    if (last && !last.ok) expect(last.error.kind).toBe('incomplete');
  });
});

test('active usage and account probes persist state via detach when state is stale', async () => {
  const rec = record({ state: null });
  const stateRepo = createStatefulRepo(null);
  await withMockedFetch(request => {
    if (request.url.endsWith('/models')) return Response.json({ data: [rawModel({ id: 'kimi-for-coding', display_name: 'K9.9 Preview' })] });
    if (request.url.endsWith('/usages')) return Response.json(usage());
    if (request.url.endsWith('/me')) return Response.json(profile);
    return new Response(frames.chat, { headers: { 'content-type': 'text/event-stream' } });
  }, async () => {
    const [model] = await kimiCodeUpstreamPlugin.getModels(rec, { fetcher: testFetcher, repo: stateRepo.repo });
    const run = await runPipeline('openaiChatCompletions', rec, model, {
      model: model.id,
      messages: [{ role: 'user', content: 'hi' }],
    }, { repo: stateRepo.repo });
    expect(run.response.outcome.kind).toBe('stream');
    expect(stateRepo.read().usageProbe?.observation?.data).toEqual(usage());
    expect(stateRepo.read().accountProbe?.observation?.data.userId).toBe('fake-user');
  });
});
