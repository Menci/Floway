import { expect, test, vi } from 'vitest';

import { getCompiledDataPlane } from '../../../../src/pipelines/compiled.ts';
import { createTestPipelineEnv, makeTestApiKey } from '../../common/test-fixtures.ts';
import {
  invokeHttpEntry,
  makeFunctionCallTurnEvents,
  makeSimpleResponseEvents,
  parseSseEvents,
  seedUpstreamModel,
  withStubResponses,
} from '../openai-responses/fixtures.ts';
import { tokenCountsFromUsage } from '@floway-dev/gateway-repo/testing';
import { DEFAULT_WEB_SEARCH_CONFIG } from '@floway-dev/gateway-web-search/testing';
import type { TextValue } from '@floway-dev/json-shared';
import { ok } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import { sseResponse, withMockedFetch } from '@floway-dev/test-utils';
import { stubUpstreamOptions } from '@floway-dev/upstream/testing';

const messages = [{ role: 'user', content: 'Find a city guide' }];
const path = '/v1/chat/completions';
const options = { search_context_size: 'low', user_location: { type: 'approximate', approximate: { city: 'Taipei' } } };

test.each([false, true])('keeps the Chat search call private and returns the answer with combined usage (stream=%s)', async stream => {
  const env = createTestPipelineEnv();
  await env.repo.webSearchConfig.save({ ...DEFAULT_WEB_SEARCH_CONFIG, backend: 'tavily', tavily: { apiKey: 'test' } });
  const { model } = await seedUpstreamModel(env.repo, { model: { options: stubUpstreamOptions({ openaiResponsesWebSearch: 'shim' }) } });
  const tools = stream ? [{ type: 'function', function: { name: 'web_search', parameters: { type: 'object' } } }] : [];
  const tool_choice = stream ? 'auto' : 'none';
  const rounds: CanonicalOpenAIResponsesPayload<TextValue>[] = [];
  const calls: Request[] = [];
  const { response, bodyText } = await withMockedFetch(request => {
    calls.push(request);
    return Response.json({ results: [{ title: 'Guide', url: 'https://example.test/', content: 'Visit Taipei' }] });
  }, async () => await withStubResponses({
    onGenerate: async ({ payload }) => {
      rounds.push(payload);
      const name = payload.tools?.find(t => t.type === 'function')?.name ?? 'missing';
      const events = rounds.length === 1
        ? makeFunctionCallTurnEvents({
            model: model.id, name, callId: 'call_1', itemId: 'fc_1',
            argumentsJson: '{"query":"city guide"}',
          })
        : makeSimpleResponseEvents({ model: model.id, text: 'Answer from Taipei' });
      return { response: { kind: 'events', events: events.map(event => ok(event)) } };
    },
  }, async () => await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiChatCompletions, env, {
    path, body: { model: model.id, messages, stream, tools, tool_choice, web_search_options: options, stream_options: { include_usage: true } },
  })));
  expect(response.status, bodyText).toBe(200);
  const name = rounds[0]?.tools?.find(t => t.type === 'function')?.name;
  expect(name).toMatch(/^web_search_/);
  expect(rounds[0]).toMatchObject({
    tools: [{ name, type: 'function', description: expect.stringContaining('Taipei'), parameters: { required: ['query'] } }],
    tool_choice: { type: 'function', name },
  });
  expect(rounds[0]).not.toHaveProperty('max_output_tokens');
  expect(rounds).toHaveLength(2);
  expect(rounds[1]?.input).toContainEqual(expect.objectContaining({
    type: 'function_call_output', call_id: 'call_1', output: expect.stringContaining('Visit Taipei'),
  }));
  if (stream) {
    expect(rounds[1]).toMatchObject({ tools: [{ type: 'function', name: 'web_search' }], tool_choice: 'auto' });
  }
  expect(calls).toHaveLength(1);
  expect(calls[0]?.url).toBe('https://api.tavily.com/search');
  expect(await calls[0]!.json()).toEqual({ query: 'city guide', max_results: 10 });
  expect(await env.repo.webSearchUsage.listAll()).toMatchObject([{ action: 'search', requests: 1 }]);
  expect(bodyText).toContain('Answer from Taipei');
  expect(bodyText).not.toContain('tool_calls');
  expect(bodyText).not.toContain(name!);
  const usage = { prompt_tokens: 27, completion_tokens: 11, total_tokens: 38 };
  if (stream) {
    const frames = parseSseEvents(bodyText);
    expect(frames.at(-1)?.data).toBe('[DONE]');
    expect(JSON.parse(frames.at(-2)!.data)).toMatchObject({ choices: [], usage });
  } else {
    expect(JSON.parse(bodyText)).toMatchObject({ usage });
  }
});

test.each(['qwen', 'deepseek'] as const)('reassembles a private query on %s and leaves the forced client tool to the caller', async vendorDialect => {
  const env = createTestPipelineEnv();
  await env.repo.webSearchConfig.save({ ...DEFAULT_WEB_SEARCH_CONFIG, backend: 'tavily', tavily: { apiKey: 'test' } });
  const { model } = await seedUpstreamModel(env.repo, {
    model: { endpoints: { openaiChatCompletions: {}, openaiResponses: {} }, options: stubUpstreamOptions({ vendorDialect }) },
  });
  const tools = [{ type: 'function', function: { name: 'web_search', parameters: { type: 'object' } } }];
  const tool_choice = { type: 'function', function: { name: 'web_search' } };
  const controls = { stop: ['END'], seed: 41, future_field: 'keep', max_completion_tokens: 5, logprobs: true, tools, tool_choice };
  const sent: unknown[] = [];
  const requests: unknown[] = [];
  const { response, bodyText } = await withMockedFetch(async request => {
    requests.push({ url: request.url, body: await request.json() });
    return Response.json({ results: [{ title: 'Guide', url: 'https://example.test/', content: 'Travel tips' }] });
  }, async () => await withStubResponses({
    onChatCompletions: async ({ payload }) => {
      sent.push(payload);
      const name = payload.tools?.find(t => t.type === 'function')?.function.name;
      if (!name) throw new Error('Missing Chat function declaration');
      const id = sent.length === 1 ? 'plan' : 'client';
      const base = { id, model: model.id, created: 1, object: 'chat.completion.chunk' as const };
      const partial = { index: 0, id, type: 'function' as const, function: { name, arguments: '{"query":' } };
      const last = { index: 0, function: { arguments: '"guide"}' } };
      return [
        { ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [partial] }, finish_reason: null }] },
        { ...base, choices: [{ index: 0, delta: { tool_calls: [last] }, finish_reason: 'tool_calls' }] },
        {
          ...base, choices: [],
          usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13, prompt_tokens_details: { cached_tokens: 2 } },
        },
      ];
    },
  }, async () => await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiChatCompletions, env, {
    path, body: { model: model.id, messages, web_search_options: options, ...controls },
  })));
  expect(response.status, bodyText).toBe(200);
  expect(sent).toHaveLength(2);
  expect(sent[0]).not.toHaveProperty('stop');
  expect(sent[0]).not.toHaveProperty('logprobs');
  expect(sent[0]).not.toHaveProperty('max_completion_tokens');
  if (vendorDialect === 'deepseek') {
    expect(sent[0]).toHaveProperty('thinking.type', 'disabled');
    expect(sent[1]).toHaveProperty('messages.1.reasoning_content', '');
    expect(sent[1]).not.toHaveProperty('thinking');
  }
  expect(sent[1]).toMatchObject(controls);
  expect(sent[1]).toHaveProperty('messages.2.tool_call_id', 'plan');
  expect(requests).toEqual([{ url: 'https://api.tavily.com/search', body: { query: 'guide', max_results: 10 } }]);
  expect(JSON.parse(bodyText)).toMatchObject({
    choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [{ id: 'client', function: { name: 'web_search' } }] } }],
    usage: { prompt_tokens: 20, completion_tokens: 6, total_tokens: 26, prompt_tokens_details: { cached_tokens: 4 } },
  });
  const rows = await env.repo.usage.listAll();
  expect(rows).toHaveLength(1);
  expect(tokenCountsFromUsage(rows[0]!)).toEqual({ input: 16, input_cache_read: 4, output: 6 });
});

test.each([
  { endpoints: { openaiChatCompletions: {} }, mode: 'native' },
  { endpoints: { openaiChatCompletions: {} }, mode: 'shim' },
  { endpoints: { openaiChatCompletions: {}, openaiResponses: {}, anthropicMessages: {} }, mode: 'shim' },
] as const)('keeps native Chat controls for $endpoints regardless of Responses mode $mode', async ({ endpoints, mode }) => {
  const env = createTestPipelineEnv();
  const { model } = await seedUpstreamModel(env.repo, { model: { endpoints, options: stubUpstreamOptions({ openaiResponsesWebSearch: mode }) } });
  const controls = { n: 2, seed: 41, stop: ['END'], temperature: 0.3, future_control: 'preserved' };
  const web_search_options = mode === 'native' ? { ...options, future: true } : options;
  const tools = [{ type: 'function', function: { name: 'web_search', parameters: { type: 'object' } } }];
  const sent: unknown[] = [];
  const readConfig = vi.spyOn(env.repo.webSearchConfig, 'get');
  const { response, bodyText } = await withStubResponses({
    onChatCompletions: async ({ payload }) => {
      sent.push(payload);
      return [{
        id: 'chatcmpl_1', object: 'chat.completion.chunk', created: 1, model: model.id,
        choices: [{ index: 0, delta: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }],
      }];
    },
  }, async () => await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiChatCompletions, env, {
    path, body: { model: model.id, messages, ...controls, web_search_options, tools },
  }));
  expect(response.status, bodyText).toBe(200);
  expect(sent).toMatchObject([{ ...controls, web_search_options, tools }]);
  expect(readConfig).not.toHaveBeenCalled();
});

test.each([
  { web_search_options: { search_context_size: 'huge' } },
  { web_search_options: { user_location: { type: 'approximate', approximate: [] } } },
  { web_search_options: { user_location: { type: 'approximate', approximate: { unknown: 'x' } } } },
  { web_search_options: { filters: { allowed_domains: [] } } },
])('rejects invalid translated Chat search options before dispatch (%j)', async fields => {
  const env = createTestPipelineEnv();
  const { model } = await seedUpstreamModel(env.repo);
  const fetch = vi.fn(() => Response.json({}));
  const { response } = await withMockedFetch(fetch, async () => await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiChatCompletions, env, {
    path, body: { model: model.id, messages, ...fields },
  }));
  expect(response.status).toBe(400);
  expect(fetch).not.toHaveBeenCalled();
  expect(await env.repo.webSearchUsage.listAll()).toEqual([]);
});

test.each(['{}', '{"query":"  "}', '{"query":"ok","domains":[]}', '{invalid'])('rejects invalid model search parameters without querying or answering (%s)', async argumentsJson => {
  const env = createTestPipelineEnv();
  await env.repo.webSearchConfig.save({ ...DEFAULT_WEB_SEARCH_CONFIG, backend: 'tavily', tavily: { apiKey: 'test' } });
  const { model } = await seedUpstreamModel(env.repo);
  const fetch = vi.fn(() => Response.json({ results: [] }));
  let rounds = 0;
  const { response, bodyText } = await withStubResponses({
    onGenerate: async ({ payload }) => {
      rounds++;
      const name = payload.tools?.find(t => t.type === 'function')?.name ?? 'missing';
      const events = makeFunctionCallTurnEvents({ model: model.id, name, callId: 'call_1', itemId: 'fc_1', argumentsJson });
      return { response: { kind: 'events', events: events.map(event => ok(event)) } };
    },
  }, async () => await withMockedFetch(fetch, async () => await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiChatCompletions, env, {
    path, body: { model: model.id, messages, web_search_options: {} },
  })));
  expect(response.status, bodyText).toBe(502);
  expect(rounds).toBe(1);
  expect(fetch).not.toHaveBeenCalled();
  expect(await env.repo.webSearchUsage.listAll()).toEqual([]);
});

test('preserves the upstream status, header and original error when Chat search runs on Messages', async () => {
  const env = createTestPipelineEnv({ auth: { apiKey: makeTestApiKey({ dumpRetentionSeconds: 3600 }) } });
  await env.repo.webSearchConfig.save({ ...DEFAULT_WEB_SEARCH_CONFIG, backend: 'tavily', tavily: { apiKey: 'test' } });
  const { model } = await seedUpstreamModel(env.repo, { model: { endpoints: { anthropicMessages: {} } } });
  const error = { type: 'error', error: { type: 'rate_limit_error', message: 'Try later' } };
  const urls: string[] = [];
  const { response, bodyText } = await withMockedFetch(request => {
    urls.push(request.url);
    return Response.json(error, { status: 429, headers: { 'retry-after': '10' } });
  }, async () => await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiChatCompletions, env, {
    path, body: { model: model.id, messages, web_search_options: options },
  }));
  expect(response.status, bodyText).toBe(429);
  expect(response.headers.get('retry-after')).toBe('10');
  expect(JSON.parse(bodyText)).toMatchObject({ error: { message: 'Try later' } });
  expect(urls).toEqual(['https://custom.example.com/messages']);
  const record = env.dumpStubs.stored[0]!.record;
  expect(record.meta.targetApi).toBe('anthropicMessages');
  expect(record.response.upstream?.status).toBe(429);
  const original = record.response.upstream?.body;
  if (original?.type !== 'bytes' || original.body.kind !== 'bytes') throw new Error('Missing upstream response body');
  expect(JSON.parse(new TextDecoder().decode(original.body.bytes))).toEqual(error);
  expect(await env.repo.webSearchUsage.listAll()).toEqual([]);
});

const searchTurn = (api: string, turn: number, name: string) => {
  const args = turn === 0 ? { query: 'guide' } : undefined;
  const id = `call_${turn}`;
  const model = 'gpt-test-wire';
  if (api === 'openaiChatCompletions') {
    const delta = args
      ? { role: 'assistant', tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }
      : { role: 'assistant', content: 'done' };
    const chunk = {
      object: 'chat.completion.chunk', id: `chatcmpl_${turn}`, model, created: 1,
      choices: [{ index: 0, delta, finish_reason: 'stop' }],
      usage: { prompt_tokens: 3, completion_tokens: 2 },
    };
    return sseResponse(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
  }
  if (api === 'anthropicMessages') {
    const events = [
      {
        type: 'message_start',
        message: { type: 'message', id: `msg_${turn}`, role: 'assistant', model, content: [], usage: { input_tokens: 1, output_tokens: 0 } },
      },
      { type: 'content_block_start', index: 0, content_block: args ? { type: 'tool_use', name, id, input: {} } : { type: 'text', text: '' } },
      {
        type: 'content_block_delta', index: 0,
        delta: args ? { type: 'input_json_delta', partial_json: JSON.stringify(args) } : { type: 'text_delta', text: 'done' },
      },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: args ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ];
    return sseResponse(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
  }
  const parts = [args ? { functionCall: { name, args } } : { text: 'done' }];
  const candidates = [{ index: 0, content: { role: 'model', parts }, finishReason: 'STOP' }];
  if (!args) candidates.push({ index: 1, content: { role: 'model', parts: [{ text: 'alternative' }] }, finishReason: 'STOP' });
  return sseResponse(`data: ${JSON.stringify({ candidates })}\n\n`);
};

test.each([
  { api: 'openaiChatCompletions', path: '/chat/completions', tool: 'tools.0.function' },
  { api: 'anthropicMessages', path: '/messages', tool: 'tools.0' },
  { api: 'geminiGenerateContent', path: '/models/gpt-test-wire:streamGenerateContent?alt=sse', tool: 'tools.0.functionDeclarations.0' },
] as const)('runs Chat search on $api and records the actual target', async ({ api, path: modelPath, tool }) => {
  const env = createTestPipelineEnv({ auth: { apiKey: makeTestApiKey({ dumpRetentionSeconds: 3600 }) } });
  await env.repo.webSearchConfig.save({ ...DEFAULT_WEB_SEARCH_CONFIG, backend: 'tavily', tavily: { apiKey: 'test' } });
  const { model } = await seedUpstreamModel(env.repo, {
    model: { endpoints: { [api]: {} }, options: stubUpstreamOptions({ vendorDialect: api === 'openaiChatCompletions' ? 'mistral' : 'standard' }) },
  });
  const rounds: unknown[] = [];
  const searches: unknown[] = [];
  const { response, bodyText } = await withMockedFetch(async request => {
    if (request.url === `https://custom.example.com${modelPath}`) {
      const payload = await request.json();
      rounds.push(payload);
      const declaration = payload.tools?.[0];
      return searchTurn(api, rounds.length - 1, declaration?.name ?? declaration?.function?.name ?? declaration?.functionDeclarations?.[0]?.name);
    }
    searches.push({ url: request.url, body: await request.json() });
    return Response.json({ results: [{ title: 'Guide', url: 'https://example.test/', content: 'Travel tips' }] });
  }, async () => await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiChatCompletions, env, {
    path,
    body: {
      model: model.id, messages, web_search_options: { search_context_size: 'low' }, stop: ['END'], seed: 41,
      n: api === 'geminiGenerateContent' ? 2 : 1,
    },
  }));
  expect(response.status, bodyText).toBe(200);
  expect(rounds[0]).toHaveProperty(`${tool}.name`, expect.stringMatching(/^web_search_/));
  expect(rounds[0]).not.toHaveProperty('web_search_options');
  expect(rounds).toHaveLength(2);
  expect(searches).toEqual([{ url: 'https://api.tavily.com/search', body: { query: 'guide', max_results: 10 } }]);
  expect(JSON.stringify(rounds[1])).toContain('Travel tips');
  if (api === 'geminiGenerateContent') {
    expect(rounds[0]).toHaveProperty('generationConfig.candidateCount', 1);
    expect(rounds[0]).not.toHaveProperty('generationConfig.maxOutputTokens');
    expect(rounds[0]).not.toHaveProperty('generationConfig.stopSequences');
    expect(rounds[1]).toMatchObject({ generationConfig: { candidateCount: 2, stopSequences: ['END'], seed: 41 } });
  } else if (api === 'anthropicMessages') {
    expect(rounds[1]).toHaveProperty('stop_sequences', ['END']);
    expect(rounds[1]).toHaveProperty('tools.0.name', expect.stringMatching(/^web_search_/));
    expect(rounds[1]).toHaveProperty('tool_choice.type', 'none');
  } else {
    expect(rounds[1]).toHaveProperty('stop', ['END']);
    expect(JSON.parse(bodyText).usage).toMatchObject({ prompt_tokens: 6, completion_tokens: 4, total_tokens: 10 });
  }
  const answers = api === 'geminiGenerateContent' ? ['done', 'alternative'] : ['done'];
  expect(JSON.parse(bodyText)).toMatchObject({
    choices: answers.map(content => ({ message: { role: 'assistant', content }, finish_reason: 'stop' })),
  });
  expect(await env.repo.webSearchUsage.listAll()).toMatchObject([{ action: 'search', requests: 1 }]);
  expect(env.dumpStubs.stored[0]?.record.meta.targetApi).toBe(api === 'openaiChatCompletions' ? null : api);
});
