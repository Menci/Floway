import { expect, test, vi } from 'vitest';

import { getCompiledDataPlane } from '../../../../src/pipelines/compiled.ts';
import { createTestPipelineEnv, makeTestApiKey } from '../../common/test-fixtures.ts';
import {
  invokeHttpEntry,
  makeFunctionCallTurnEvents,
  makeSimpleResponseEvents,
  seedUpstreamModel,
  withStubResponses,
} from '../openai-responses/fixtures.ts';
import { DEFAULT_WEB_SEARCH_CONFIG } from '@floway-dev/gateway-web-search/testing';
import type { TextValue } from '@floway-dev/json-shared';
import { ok } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import { sseResponse, withMockedFetch } from '@floway-dev/test-utils';
import { stubUpstreamOptions } from '@floway-dev/upstream/testing';

const messages = [{ role: 'user', content: 'Find a city guide' }];
const path = '/v1/chat/completions';
const options = { search_context_size: 'low', user_location: { type: 'approximate', approximate: { city: 'Taipei' } } };

test.each([false, true])('executes Chat Completions web_search_options through a Responses shim (stream=%s)', async stream => {
  const env = createTestPipelineEnv();
  await env.repo.webSearchConfig.save({ ...DEFAULT_WEB_SEARCH_CONFIG, backend: 'tavily', tavily: { apiKey: 'test' } });
  const { model } = await seedUpstreamModel(env.repo, { model: { options: stubUpstreamOptions({ openaiResponsesWebSearch: 'shim' }) } });
  const tools = stream ? [{ type: 'function', function: { name: 'web_search', parameters: { type: 'object' } } }] : [];
  const name = stream ? 'web_search_2' : 'web_search';
  const rounds: CanonicalOpenAIResponsesPayload<TextValue>[] = [];
  const calls: Request[] = [];
  const { response, bodyText } = await withMockedFetch(request => {
    calls.push(request);
    return Response.json({ results: [{ title: 'Guide', url: 'https://example.test/', content: 'Visit Taipei' }] });
  }, async () => await withStubResponses({
    onGenerate: async ({ payload }) => {
      rounds.push(payload);
      const events = rounds.length === 1
        ? makeFunctionCallTurnEvents({
            model: model.id, name, callId: 'call_1', itemId: 'fc_1',
            argumentsJson: '{"search_query":[{"q":"city guide"}]}',
          })
        : makeSimpleResponseEvents({ model: model.id, text: 'Answer from Taipei' });
      return { response: { kind: 'events', events: events.map(event => ok(event)) } };
    },
  }, async () => await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiChatCompletions, env, {
    path, body: { model: model.id, messages, stream, tools, web_search_options: options },
  })));
  expect(response.status, bodyText).toBe(200);
  expect(rounds[0]).toMatchObject({
    tools: [...tools.map(t => ({ type: 'function', name: t.function.name })), { name, type: 'function', description: expect.stringContaining('Taipei') }],
    tool_choice: { type: 'function', name },
  });
  expect(rounds).toHaveLength(2);
  expect(rounds[1]?.input).toContainEqual(expect.objectContaining({
    type: 'function_call_output', call_id: 'call_1', output: expect.stringContaining('Visit Taipei'),
  }));
  expect(calls).toHaveLength(1);
  expect(calls[0]?.url).toBe('https://api.tavily.com/search');
  expect(await calls[0]!.json()).toEqual({ query: 'city guide', max_results: 10 });
  expect(await env.repo.webSearchUsage.listAll()).toMatchObject([{ action: 'search', requests: 1 }]);
  expect(bodyText).toContain('Answer from Taipei');
  expect(bodyText).not.toContain('tool_calls');
  if (stream) expect(bodyText).toContain('data: [DONE]');
});

test('keeps native Chat Completions search options and client functions intact', async () => {
  const env = createTestPipelineEnv();
  const { model } = await seedUpstreamModel(env.repo, { model: { endpoints: { openaiChatCompletions: {} } } });
  const web_search_options = { ...options, future: true };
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
    path, body: { model: model.id, messages, web_search_options, tools },
  }));
  expect(response.status, bodyText).toBe(200);
  expect(sent).toMatchObject([{ web_search_options, tools }]);
  expect(readConfig).not.toHaveBeenCalled();
});

test.each([
  { web_search_options: { search_context_size: 'huge' } },
  { web_search_options: { user_location: { type: 'approximate', approximate: [] } } },
  { web_search_options: { user_location: { type: 'approximate', approximate: { unknown: 'x' } } } },
  { web_search_options: { filters: { allowed_domains: [] } } },
  { web_search_options: {}, tool_choice: 'none' },
  { web_search_options: {}, function_call: { name: 'client_tool' } },
])('rejects invalid or conflicting translated Chat search options before dispatch (%j)', async fields => {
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

test('projects Chat search to a native Responses tool without intercepting the client web_search function', async () => {
  const env = createTestPipelineEnv();
  const { model } = await seedUpstreamModel(env.repo, { model: { options: stubUpstreamOptions({ openaiResponsesWebSearch: 'native' }) } });
  const tools = [{ type: 'function', function: { name: 'web_search', parameters: { type: 'object' } } }];
  const sent: unknown[] = [];
  const { response, bodyText } = await withStubResponses({
    onGenerate: async ({ payload }) => {
      sent.push(payload);
      return { response: { kind: 'events', events: makeSimpleResponseEvents({ model: model.id }).map(event => ok(event)) } };
    },
  }, async () => await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiChatCompletions, env, {
    path, body: { model: model.id, messages, web_search_options: options, tools },
  }));
  expect(response.status, bodyText).toBe(200);
  expect(sent).toMatchObject([{
    tools: [
      { type: 'function', name: 'web_search' },
      { type: 'web_search', search_context_size: 'low', user_location: { type: 'approximate', city: 'Taipei' } },
    ],
    tool_choice: { type: 'web_search' },
  }]);
  expect(await env.repo.webSearchUsage.listAll()).toEqual([]);
});

test('preserves the upstream status, header and original error when Chat search runs on Messages', async () => {
  const env = createTestPipelineEnv({ auth: { apiKey: makeTestApiKey({ dumpRetentionSeconds: 3600 }) } });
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

const searchTurn = (api: string, turn: number) => {
  const args = turn === 0 ? { search_query: [{ q: 'guide' }] } : undefined;
  const name = 'web_search';
  const id = `call_${turn}`;
  const model = 'gpt-test-wire';
  if (api === 'openaiChatCompletions') {
    const delta = args
      ? { role: 'assistant', tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }
      : { role: 'assistant', content: 'done' };
    const chunk = {
      object: 'chat.completion.chunk', id: `chatcmpl_${turn}`, model, created: 1,
      choices: [{ index: 0, delta, finish_reason: args ? 'tool_calls' : 'stop' }],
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
  return sseResponse(`data: ${JSON.stringify({ candidates: [{ index: 0, content: { role: 'model', parts }, finishReason: 'STOP' }] })}\n\n`);
};

test.each([
  { api: 'openaiChatCompletions', path: '/chat/completions', tool: 'tools.0.function' },
  { api: 'anthropicMessages', path: '/messages', tool: 'tools.0' },
  { api: 'geminiGenerateContent', path: '/models/gpt-test-wire:streamGenerateContent?alt=sse', tool: 'tools.0.functionDeclarations.0' },
] as const)('runs Chat search on $api and records the actual target', async ({ api, path: modelPath, tool }) => {
  const env = createTestPipelineEnv({ auth: { apiKey: makeTestApiKey({ dumpRetentionSeconds: 3600 }) } });
  await env.repo.webSearchConfig.save({ ...DEFAULT_WEB_SEARCH_CONFIG, backend: 'tavily', tavily: { apiKey: 'test' } });
  const { model } = await seedUpstreamModel(env.repo, {
    model: { endpoints: { [api]: {} }, options: stubUpstreamOptions({ openaiResponsesWebSearch: 'shim' }) },
  });
  const rounds: unknown[] = [];
  const searches: unknown[] = [];
  const { response, bodyText } = await withMockedFetch(async request => {
    if (request.url === `https://custom.example.com${modelPath}`) {
      rounds.push(await request.json());
      return searchTurn(api, rounds.length - 1);
    }
    searches.push({ url: request.url, body: await request.json() });
    return Response.json({ results: [{ title: 'Guide', url: 'https://example.test/', content: 'Travel tips' }] });
  }, async () => await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiChatCompletions, env, {
    path,
    body: { model: model.id, messages, web_search_options: { search_context_size: 'low' } },
  }));
  expect(response.status, bodyText).toBe(200);
  expect(rounds[0]).toHaveProperty(`${tool}.name`, 'web_search');
  expect(rounds[0]).not.toHaveProperty('web_search_options');
  expect(rounds).toHaveLength(2);
  expect(searches).toEqual([{ url: 'https://api.tavily.com/search', body: { query: 'guide', max_results: 10 } }]);
  expect(JSON.stringify(rounds[1])).toContain('Travel tips');
  expect(JSON.parse(bodyText)).toMatchObject({ choices: [{ message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }] });
  expect(await env.repo.webSearchUsage.listAll()).toMatchObject([{ action: 'search', requests: 1 }]);
  expect(env.dumpStubs.stored[0]?.record.meta.targetApi).toBe(api);
});
