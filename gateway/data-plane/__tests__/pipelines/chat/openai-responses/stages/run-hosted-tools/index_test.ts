import { describe, expect, it, vi } from 'vitest';

import { affinityCodecFor, sidecarCodecFactoryFor, SidecarDomain } from '../../../../../../src/pipelines/chat/common/index.ts';
import { getCompiledHttpRoute } from '../../../../../../src/pipelines/compiled.ts';
import {
  createTestPipelineEnv,
  makeTestApiKey,
  rawHttpBodyFromInboundBody,
} from '../../../../common/test-fixtures.ts';
import {
  invokeHttpEntry,
  makeFunctionCallTurnEvents,
  makeSimpleResponseEvents,
  parseSseEvents,
  seedUpstreamModel,
  type StubResponsesHandlers,
  withStubResponses,
} from '../../fixtures.ts';
import { resolveClientSettings } from '@floway-dev/gateway-contracts';
import { createOpenAIResponsesContentHasher, quantizeOpenAIResponsesRefreshedAt, SqlRepo } from '@floway-dev/gateway-repo';
import { createSqliteTestDb } from '@floway-dev/gateway-repo/testing';
import { DEFAULT_WEB_SEARCH_CONFIG } from '@floway-dev/gateway-web-search/testing';
import { isReplayableBody, readReplayableBody } from '@floway-dev/http';
import { encodeBase64, isLazyText, type LazyText, type TextValue } from '@floway-dev/json-shared';
import { createHostScope, createStream, err, ok, type Result } from '@floway-dev/pipeline';
import { isLazyUploadedFile, sseFrame } from '@floway-dev/protocols/common';
import {
  serializeOpenAIImagesEditsJsonPayload,
  type OpenAIImagesEditsRequest,
  type OpenAIImagesGenerationsPayload,
  type OpenAIImagesStreamItem,
} from '@floway-dev/protocols/openai-images';
import {
  openaiResponsesResultToEvents,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesOutputItemEx,
  type OpenAIResponsesResultEx,
} from '@floway-dev/protocols/openai-responses';
import { jsonResponse, MemoryFileStore, runPipeline, withMockedFetch } from '@floway-dev/test-utils';
import {
  operationOk,
  transportError,
  type OperationStreamError,
} from '@floway-dev/upstream';
import {
  createMockHttpPipelines,
  stubUpstreamOptions,
  stubUpstreamServices,
  stubUpstreamSnapshot,
} from '@floway-dev/upstream/testing';

const withMockedTavily = async <T>(
  onSearch: (query: string) => void,
  run: () => Promise<T>,
): Promise<T> => await withMockedFetch(async request => {
  if (request.url === 'https://api.tavily.com/search') {
    const body = await request.json() as { query: string };
    onSearch(body.query);
    return jsonResponse({
      results: [
        {
          title: 'Floway Docs',
          url: 'https://example.test/floway',
          content: `Result for ${body.query}`,
        },
      ],
    });
  }
  throw new Error(`Unexpected fetch ${request.url}`);
}, run);

const searchEnv = async (passthrough = false) => {
  const env = createTestPipelineEnv();
  const model = passthrough ? 'gpt-alpha' : 'gpt-search';
  await env.repo.webSearchConfig.save({
    ...DEFAULT_WEB_SEARCH_CONFIG,
    backend: 'tavily',
    tavily: { apiKey: 'tvly-test' },
    ...(passthrough ? { passthroughOpenAiSearch: { enabled: true, upstreamId: 'up_test_1', model } } : {}),
  });
  await seedUpstreamModel(env.repo, { model: { id: model, options: stubUpstreamOptions({ openaiResponsesWebSearch: 'shim' }) } });
  return { env, model };
};

const searchTurns = (argumentsJson: string) => {
  const inputs: CanonicalOpenAIResponsesPayload<TextValue>[] = [];
  const onGenerate: StubResponsesHandlers['onGenerate'] = async ({ payload, model }) => {
    inputs.push(payload);
    const events = inputs.length === 1
      ? makeFunctionCallTurnEvents({
          model: model.id, callId: 'call_search', itemId: 'fc_search', name: 'web_search', argumentsJson,
          usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
        })
      : makeSimpleResponseEvents({ model: model.id, usage: { input_tokens: 30, output_tokens: 12, total_tokens: 42 } });
    return { response: { kind: 'events', events: events.map(event => ok(event)) } };
  };
  return { inputs, onGenerate };
};

describe('OpenAI Responses hosted-tools ReAct loop and sub-request boundaries', () => {
  it.each([
    { scenario: 'auto', choice: 'auto', accepted: true },
    { scenario: 'a native call already used the budget', choice: 'auto', nativeSearch: true, accepted: false },
    { scenario: 'no tools', choice: 'none', accepted: false },
    { scenario: 'forced client function', choice: { type: 'function', name: 'calendar' }, accepted: false },
    {
      scenario: 'client-only subset',
      choice: { type: 'allowed_tools', mode: 'auto', tools: [{ type: 'function', name: 'calendar' }] },
      accepted: false,
    },
    {
      scenario: 'mixed required subset',
      choice: { type: 'allowed_tools', mode: 'required', tools: [{ type: 'web_search' }, { type: 'function', name: 'calendar' }] },
      accepted: true,
    },
  ])('enforces the shared hosted budget and tool choice for $scenario', async ({ choice, accepted, nativeSearch }) => {
    const { env, model } = await searchEnv();
    const queries: string[] = [];
    const rounds: CanonicalOpenAIResponsesPayload<TextValue>[] = [];
    const calendar = { type: 'function', name: 'calendar', parameters: { type: 'object', properties: {} } };
    const { response, bodyText } = await withStubResponses({
      onGenerate: async ({ payload }) => {
        rounds.push(payload);
        const output: OpenAIResponsesOutputItemEx[] = (rounds.length === 1 ? ['first', 'second'] : ['late', 'calendar']).map(q => ({
          type: 'function_call', id: `fc_${q}`, call_id: `call_${q}`, status: 'completed',
          name: q === 'calendar' ? 'calendar' : 'web_search',
          arguments: q === 'calendar' ? '{}' : JSON.stringify({ search_query: [{ q }] }),
        }));
        if (nativeSearch && rounds.length === 1) {
          output.unshift({ type: 'file_search_call', id: 'fs_1', status: 'completed', queries: ['local docs'] });
        }
        const events = openaiResponsesResultToEvents({
          object: 'response', id: `resp_${rounds.length}`, status: 'completed', model, output,
          error: null, incomplete_details: null, usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
        });
        return { response: { kind: 'events', events: events.map(frame => ok(frame.event)) } };
      },
    }, async () => await withMockedTavily(q => { queries.push(q); }, async () =>
      await invokeHttpEntry(getCompiledHttpRoute('openaiResponses'), env, {
        body: {
          model, input: 'Search', max_tool_calls: 1, tool_choice: choice,
          tools: [{ type: 'web_search' }, { type: 'file_search', vector_store_ids: ['vs_test'] }, calendar],
        },
      })));
    expect(queries).toEqual(accepted ? ['first'] : []);
    expect(rounds).toHaveLength(accepted ? 2 : 1);
    expect(await env.repo.webSearchUsage.listAll()).toMatchObject(accepted ? [{ requests: 1 }] : []);
    if (!accepted && !nativeSearch) {
      expect(response.status, bodyText).toBe(500);
      expect(JSON.parse(bodyText)).toMatchObject({ type: 'error', code: 'server_error' });
      return;
    }
    expect(response.status, bodyText).toBe(200);
    const { output } = JSON.parse(bodyText) as OpenAIResponsesResultEx;
    const searches = output.filter(item => item.type === 'web_search_call');
    expect(searches).toHaveLength(accepted ? 1 : 0);
    if (nativeSearch) expect(output).toContainEqual(expect.objectContaining({ type: 'file_search_call' }));
    if (accepted) {
      expect(searches[0]).not.toHaveProperty('results');
      expect(searches[0]?.action).not.toHaveProperty('sources');
      expect(rounds[1]?.tools).toMatchObject([calendar]);
      expect(rounds[1]?.tool_choice).toEqual(typeof choice === 'string' ? 'auto'
        : { type: 'allowed_tools', mode: 'auto', tools: [{ type: 'function', name: 'calendar' }] });
      expect(output.at(-1)).toMatchObject({ type: 'function_call', name: 'calendar' });
    }
  });

  it('fails explicitly over SSE when an exhausted follow-up emits only reasoning and rejected hosted searches', async () => {
    const { env, model } = await searchEnv();
    let round = 0;
    const { response, bodyText } = await withStubResponses({
      onGenerate: async () => {
        round += 1;
        const output: OpenAIResponsesOutputItemEx[] = [
          { type: 'reasoning', id: `rs_${round}`, summary: [] },
          {
            type: 'function_call', id: `fc_${round}`, call_id: `call_${round}`, status: 'completed',
            name: 'web_search', arguments: JSON.stringify({ search_query: [{ q: `q${round}` }] }),
          },
        ];
        const events = openaiResponsesResultToEvents({
          object: 'response', id: `resp_${round}`, status: 'completed', model, output,
          error: null, incomplete_details: null, usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
        });
        return { response: { kind: 'events', events: events.map(frame => ok(frame.event)) } };
      },
    }, async () => await withMockedTavily(() => {}, async () =>
      await invokeHttpEntry(getCompiledHttpRoute('openaiResponses'), env, {
        body: { model, stream: true, input: 'Search', tools: [{ type: 'web_search' }], max_tool_calls: 1 },
      })));
    expect(round).toBe(2);
    expect(response.status, bodyText).toBe(200);
    const frames = parseSseEvents(bodyText);
    expect(frames.some(f => f.event === 'error')).toBe(true);
    const terminal = (JSON.parse(frames.find(f => f.event === 'response.failed')!.data) as { response: OpenAIResponsesResultEx }).response;
    expect(terminal.status).toBe('failed');
    expect(terminal.error?.code).toBe('server_error');
  });

  it('streams local results without sources and sums both model calls', async () => {
    const { env, model } = await searchEnv();
    const { inputs, onGenerate } = searchTurns(JSON.stringify({ search_query: [{ q: 'Floway' }] }));
    const { response, bodyText } = await withStubResponses({ onGenerate }, async () =>
      await withMockedTavily(() => {}, async () => await invokeHttpEntry(getCompiledHttpRoute('openaiResponses'), env, {
        body: {
          model, stream: true, input: 'Search', tools: [{ type: 'web_search' }],
          max_tool_calls: 1, include: ['web_search_call.results'],
        },
      })));
    expect(response.status, bodyText).toBe(200);
    expect(inputs[1]?.tool_choice).toBe('none');
    expect(inputs[1]?.max_tool_calls).toBeUndefined();
    const frames = parseSseEvents(bodyText);
    expect(frames.some(f => f.event === 'response.web_search_call.completed')).toBe(true);
    const terminal = frames.find(f => f.event === 'response.completed')!;
    const { response: result } = JSON.parse(terminal.data) as { response: OpenAIResponsesResultEx };
    expect(result.usage).toMatchObject({ input_tokens: 40, output_tokens: 17 });
    const call = result.output.find(item => item.type === 'web_search_call');
    expect(call?.results).toMatchObject([{ url: 'https://example.test/floway' }]);
    expect(call?.action).not.toHaveProperty('sources');
    expect(result.output.at(-1)?.type).toBe('message');
  });

  it('returns only sources while preserving both query results through feedback and signed replay', async () => {
    const { env, model } = await searchEnv();
    const argumentsJson = JSON.stringify({ search_query: [{ q: 'one' }, { q: 'two', recency: 7 }] });
    const { inputs, onGenerate } = searchTurns(argumentsJson);
    await withStubResponses({ onGenerate }, async () => await withMockedTavily(() => {}, async () => {
      const route = getCompiledHttpRoute('openaiResponses');
      const { response, bodyText } = await invokeHttpEntry(route, env, {
        body: { model, input: 'Search', tools: [{ type: 'web_search' }], max_tool_calls: 1, include: ['web_search_call.action.sources'] },
      });
      expect(response.status, bodyText).toBe(200);
      const { output } = JSON.parse(bodyText) as OpenAIResponsesResultEx;
      const call = output.find(item => item.type === 'web_search_call')!;
      const source = { type: 'url', url: 'https://example.test/floway' };
      expect(call.action).toEqual({ type: 'search', query: 'one | two', queries: ['one', 'two'], sources: [source, source] });
      expect(call).not.toHaveProperty('results');
      const carrier = output[output.indexOf(call) - 1];
      expect(carrier).toMatchObject({ type: 'reasoning', encrypted_content: expect.any(String) });
      vi.spyOn(env.repo.webSearchConfig, 'get').mockRejectedValue(new Error('Replay must not read search settings'));
      const replay = await invokeHttpEntry(route, env, {
        body: { model, input: [carrier, call, { role: 'user', content: 'Continue' }] },
      });
      expect(replay.response.status, replay.bodyText).toBe(200);
    }));
    const feedback = inputs[1]!.input.find(item => item.type === 'function_call_output')!;
    expect(feedback.output).toMatch(/Result for one.*Result for two/s);
    expect(inputs[2]?.input).toContainEqual(expect.objectContaining({ type: 'function_call', call_id: 'call_search', arguments: argumentsJson }));
    expect(inputs[2]?.input).toContainEqual(expect.objectContaining({ type: 'function_call_output', call_id: 'call_search', output: feedback.output }));
    expect(await env.repo.webSearchUsage.listAll()).toMatchObject([{ action: 'search', requests: 2 }]);
  });

  it.each([
    { types: undefined, field: 'search_query' },
    { types: ['image'], field: 'image_query' },
    { types: ['text', 'image'], field: 'search_query' },
  ])('declares the requested query types and expands unsigned history without loading settings for $types', async ({ types, field }) => {
    const { env, model } = await searchEnv();
    const readConfig = vi.spyOn(env.repo.webSearchConfig, 'get');
    const calls = vi.fn(() => Response.json({ results: [] }));
    const sent: CanonicalOpenAIResponsesPayload<TextValue>[] = [];
    const { response, bodyText } = await withStubResponses({
      onGenerate: async ({ payload }) => {
        sent.push(payload);
        return { response: { kind: 'events', events: makeSimpleResponseEvents({ model }).map(event => ok(event)) } };
      },
    }, async () => await withMockedFetch(calls, async () =>
      await invokeHttpEntry(getCompiledHttpRoute('openaiResponses'), env, {
        body: {
          model, tools: [{ type: 'web_search', search_content_types: types }],
          input: [{ type: 'web_search_call', action: { type: 'search', query: 'photo' } }, { role: 'user', content: 'Continue' }],
        },
      })));
    expect(response.status, bodyText).toBe(200);
    expect(sent).toHaveLength(1);
    const { input, tools } = sent[0]!;
    expect(input).toContainEqual(expect.objectContaining({
      type: 'function_call', arguments: JSON.stringify({ [field]: [{ q: 'photo' }] }),
    }));
    expect(input).toContainEqual(expect.objectContaining({ type: 'function_call_output', output: expect.stringContaining('not preserved') }));
    if (types?.includes('image')) expect(tools?.[0]).toHaveProperty('parameters.properties.image_query');
    else expect(tools?.[0]).not.toHaveProperty('parameters.properties.image_query');
    if (types && !types.includes('text')) expect(tools?.[0]).not.toHaveProperty('parameters.properties.search_query');
    else expect(tools?.[0]).toHaveProperty('parameters.properties.search_query');
    expect(readConfig).not.toHaveBeenCalled();
    expect(calls).not.toHaveBeenCalled();
    expect(await env.repo.webSearchUsage.listAll()).toEqual([]);
  });

  it.each([
    { tools: undefined },
    { tools: [{ type: 'web_search', search_content_types: ['image'] }] },
  ])('replays the original signed v1 text search without outputText with tools=$tools', async ({ tools }) => {
    const { env, model } = await searchEnv();
    const action = { type: 'search', query: 'old' };
    const codec = sidecarCodecFactoryFor(env.services.auth).codecFor(SidecarDomain.OpenAIResponsesHostedToolCall);
    const encrypted = await codec.encode({
      v: 1, type: 'web_search_call',
      functionCall: { type: 'function_call', name: 'web_search', call_id: 'saved', arguments: '{"search_query":[{"q":"old"}]}', status: 'completed' },
      data: { action, results: [{ type: 'text_result', title: 'Saved', url: 'https://example.test/', snippet: 'Previous result' }] },
    });
    const input = [
      { type: 'reasoning', summary: [], encrypted_content: encrypted },
      { type: 'web_search_call', action }, { role: 'user', content: 'Continue' },
    ];
    const readConfig = vi.spyOn(env.repo.webSearchConfig, 'get');
    const fetch = vi.fn(() => Response.json({ results: [] }));
    const sent: unknown[] = [];
    const { response, bodyText } = await withStubResponses({
      onGenerate: async ({ payload }) => {
        sent.push(...payload.input);
        return { response: { kind: 'events', events: makeSimpleResponseEvents({ model }).map(event => ok(event)) } };
      },
    }, async () => await withMockedFetch(fetch, async () =>
      await invokeHttpEntry(getCompiledHttpRoute('openaiResponses'), env, { body: { model, input, tools } })));
    expect(response.status, bodyText).toBe(200);
    expect(sent).toContainEqual(expect.objectContaining({ type: 'function_call', call_id: 'saved', arguments: '{"search_query":[{"q":"old"}]}' }));
    expect(sent).toContainEqual(expect.objectContaining({ type: 'function_call_output', call_id: 'saved', output: expect.stringContaining('Previous result') }));
    expect(readConfig).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(await env.repo.webSearchUsage.listAll()).toEqual([]);
  });

  it('passes native image settings and unknown fields through without selecting a local backend', async () => {
    const env = createTestPipelineEnv();
    const { model } = await seedUpstreamModel(env.repo, { model: { options: stubUpstreamOptions({ openaiResponsesWebSearch: 'native' }) } });
    const tools = [{ type: 'web_search', search_content_types: ['image', 'future'], image_settings: { max_results: 3, future: true } }];
    const readConfig = vi.spyOn(env.repo.webSearchConfig, 'get');
    const sent: unknown[] = [];
    const { response, bodyText } = await withStubResponses({
      onGenerate: async ({ payload }) => {
        sent.push(payload.tools);
        return { response: { kind: 'events', events: makeSimpleResponseEvents({ model: model.id }).map(event => ok(event)) } };
      },
    }, async () => await invokeHttpEntry(getCompiledHttpRoute('openaiResponses'), env, {
      body: { model: model.id, input: 'Search', tools },
    }));
    expect(response.status, bodyText).toBe(200);
    expect(sent).toEqual([tools]);
    expect(readConfig).not.toHaveBeenCalled();
    expect(await env.repo.webSearchUsage.listAll()).toEqual([]);
  });

  it('streams one mixed call, keeps standalone images in model feedback and replays the exact output without searching', async () => {
    const { env, model } = await searchEnv();
    const argumentsJson = '{"image_query":[{"q":"sunset","domains":["bay.example.com","other.test"],"recency":7.0}],"search_query":[{"q":"guide"}]}';
    const { inputs, onGenerate } = searchTurns(argumentsJson);
    const requests: Request[] = [];
    const page = 'https://bay.example.com/article';
    const image = 'https://bay.example.com/bridge.jpg';
    const standalone = 'https://bay.example.com/standalone.jpg';
    const route = getCompiledHttpRoute('openaiResponses');
    await withStubResponses({ onGenerate }, async () => await withMockedFetch(request => {
      requests.push(request);
      return Response.json({
        results: [{ title: 'Bay Guide', url: page, content: 'Travel tips', images: [{ url: image, description: 'Bridge at dusk' }] }],
        images: [standalone, 'https://bay.example.com/overflow.jpg'],
      });
    }, async () => {
      const { response, bodyText } = await invokeHttpEntry(route, env, {
        body: {
          model, input: 'Search', stream: true, max_tool_calls: 1,
          tools: [{
            type: 'web_search', search_content_types: ['text', 'image'], image_settings: { max_results: 2, caption: true },
            filters: { allowed_domains: ['example.com'] }, external_web_access: false, search_context_size: 'low',
          }],
          include: ['web_search_call.results', 'web_search_call.action.sources'],
        },
      });
      expect(response.status, bodyText).toBe(200);
      expect(inputs[0]?.tools).toMatchObject([{
        type: 'function', name: 'web_search',
        parameters: {
          properties: {
            search_query: { type: 'array' },
            image_query: {
              type: 'array',
              items: {
                required: ['q'], additionalProperties: false,
                properties: {
                  q: { type: 'string' }, domains: { type: 'array', items: { type: 'string' } }, recency: { type: 'integer', minimum: 0 },
                },
              },
            },
          },
        },
      }]);
      const frames = parseSseEvents(bodyText);
      expect(frames.filter(f => f.event?.startsWith('response.web_search_call.')).map(f => f.event)).toEqual([
        'response.web_search_call.in_progress', 'response.web_search_call.searching', 'response.web_search_call.completed',
      ]);
      const terminal = frames.find(f => f.event === 'response.completed')!;
      const { response: result } = JSON.parse(terminal.data) as { response: OpenAIResponsesResultEx };
      const calls = result.output.filter(item => item.type === 'web_search_call');
      expect(calls).toHaveLength(1);
      const call = calls[0]!;
      const source = { type: 'url', url: page };
      expect(call.action).toEqual({ type: 'search', query: 'guide | sunset', queries: ['guide', 'sunset'], sources: [source, source] });
      expect(call.results).toEqual([
        { type: 'text_result', title: 'Bay Guide', url: page, snippet: 'Travel tips' },
        { type: 'image_result', image_url: image, source_website_url: page, caption: 'Bridge at dusk' },
      ]);
      expect(frames.filter(f => f.event === 'response.output_item.done').map(f => JSON.parse(f.data).item)).toContainEqual(call);
      const feedback = inputs[1]!.input.find(item => item.type === 'function_call_output')!;
      expect(feedback.output).toMatch(/guide.*Travel tips.*sunset.*bridge\.jpg.*article.*Bridge at dusk.*standalone\.jpg/s);
      expect(feedback.output).not.toContain('overflow.jpg');
      const carrier = result.output[result.output.indexOf(call) - 1]!;
      if (carrier.type !== 'reasoning' || !carrier.encrypted_content) throw new Error('Missing signed search replay');
      const codec = sidecarCodecFactoryFor(env.services.auth).codecFor(SidecarDomain.OpenAIResponsesHostedToolCall);
      const inner = await affinityCodecFor(env.services.auth).unwrap(carrier.encrypted_content, 'openai-responses.reasoning.encrypted_content');
      const signed = await codec.decode(inner.value!);
      expect(signed).toHaveProperty('v', 1);
      expect(signed).toHaveProperty('data', { action: call.action, results: [], outputText: feedback.output });
      vi.spyOn(env.repo.webSearchConfig, 'get').mockRejectedValue(new Error('Must not resolve a backend on replay'));
      const { results: _, ...inputCall } = call;
      const replay = await invokeHttpEntry(route, env, { body: { model, input: [carrier, inputCall, { role: 'user', content: 'Continue' }] } });
      expect(replay.response.status, replay.bodyText).toBe(200);
      expect(inputs[2]?.input).toContainEqual(expect.objectContaining({ type: 'function_call', arguments: argumentsJson, call_id: 'call_search' }));
      expect(inputs[2]?.input).toContainEqual(feedback);
    }));
    expect(inputs).toHaveLength(3);
    expect(requests).toHaveLength(2);
    for (const request of requests) {
      expect(request.url).toBe('https://api.tavily.com/search');
      expect(request.method).toBe('POST');
      expect(request.headers.get('authorization')).toBe('Bearer tvly-test');
      expect(request.headers.get('content-type')).toBe('application/json');
    }
    expect(await Promise.all(requests.map(request => request.json()))).toEqual(expect.arrayContaining([
      { query: 'guide', include_domains: ['example.com'], max_results: 10, max_age_hours: -1 },
      {
        query: 'sunset', include_domains: ['bay.example.com'], max_results: 2, max_age_hours: -1,
        time_range: 'week', include_images: true, include_image_descriptions: true,
      },
    ]));
    expect(await env.repo.webSearchUsage.listAll()).toMatchObject([{ backend: 'tavily', action: 'search', requests: 2 }]);
  });

  it('limits each image query independently and keeps both results in a single Responses call', async () => {
    const { env, model } = await searchEnv();
    const { inputs, onGenerate } = searchTurns('{"image_query":[{"q":"one"},{"q":"two"}]}');
    const requests: unknown[] = [];
    const { response, bodyText } = await withStubResponses({ onGenerate }, async () => await withMockedFetch(async request => {
      const body = await request.json() as { query: string };
      requests.push(body);
      const url = `https://example.test/${body.query}`;
      return Response.json({ results: [{ url, images: [`${url}.jpg`, `${url}-extra.jpg`] }] });
    }, async () => await invokeHttpEntry(getCompiledHttpRoute('openaiResponses'), env, {
      body: {
        model, input: 'Search', max_tool_calls: 1, include: ['web_search_call.results'],
        tools: [{ type: 'web_search', search_content_types: ['image'], image_settings: { max_results: 1 } }],
      },
    })));
    expect(response.status, bodyText).toBe(200);
    expect(requests).toMatchObject(['one', 'two'].map(query => ({ query, max_results: 1, include_images: true })));
    const { output } = JSON.parse(bodyText) as OpenAIResponsesResultEx;
    expect(output.filter(item => item.type === 'web_search_call')).toMatchObject([{
      action: { queries: ['one', 'two'] },
      results: ['one', 'two'].map(q => ({ type: 'image_result', image_url: `https://example.test/${q}.jpg` })),
    }]);
    const feedback = inputs[1]!.input.find(item => item.type === 'function_call_output')!;
    expect(feedback.output).toMatch(/one\.jpg.*two\.jpg/s);
    expect(feedback.output).not.toContain('extra.jpg');
    expect(await env.repo.webSearchUsage.listAll()).toMatchObject([{ requests: 2 }]);
  });

  it.each([
    { include: [], failed: false },
    { include: ['web_search_call.action.sources'], failed: false },
    { include: ['web_search_call.results'], failed: false },
    { include: ['web_search_call.action.sources'], failed: true },
    { include: ['web_search_call.results', 'web_search_call.action.sources'], failed: true },
  ])('exposes only requested image fields for $include on provider failure=$failed', async ({ include, failed }) => {
    const { env, model } = await searchEnv();
    const { inputs, onGenerate } = searchTurns(JSON.stringify({ image_query: [{ q: 'photo' }] }));
    const requests: Request[] = [];
    const image = 'https://cdn.test/view?id=1&raw=1';
    const page = 'https://cdn.test/view?id=1#gallery';
    const { response, bodyText } = await withStubResponses({ onGenerate }, async () => await withMockedFetch(request => {
      requests.push(request);
      if (failed) return Response.json({ message: 'Image search denied' }, { status: 403 });
      return Response.json({
        results: [
          { url: page, images: [{ url: image, description: 'No caption requested' }, 'data:,invalid'] },
          { url: 'not a page', images: ['https://cdn.test/three.jpg'] },
          { url: 'https://CDN.test:443/four.jpg#preview', images: ['https://cdn.test/four.jpg'] },
        ],
        images: ['https://cdn.test/two.jpg'],
      });
    }, async () => await invokeHttpEntry(getCompiledHttpRoute('openaiResponses'), env, {
      body: { model, input: 'Search', tools: [{ type: 'web_search', search_content_types: ['image'] }], include },
    })));
    expect(response.status, bodyText).toBe(200);
    expect(inputs[0]?.tools?.[0]).toHaveProperty('parameters.properties.image_query');
    expect(inputs[0]?.tools?.[0]).not.toHaveProperty('parameters.properties.search_query');
    expect(requests).toHaveLength(1);
    expect(await requests[0]!.json()).toMatchObject({ query: 'photo', include_images: true });
    const { output } = JSON.parse(bodyText) as OpenAIResponsesResultEx;
    const call = output.find(item => item.type === 'web_search_call')!;
    expect(call.action).toMatchObject({ type: 'search', queries: ['photo'] });
    if (include.includes('web_search_call.results')) {
      expect(call.results).toEqual(failed
        ? [{ type: 'text_result', url: '', title: 'Search error', snippet: expect.stringContaining('Image search denied') }]
        : [{ type: 'image_result', image_url: image, source_website_url: page }]);
    } else expect(call).not.toHaveProperty('results');
    if (include.includes('web_search_call.action.sources') && !failed) {
      expect(call.action).toHaveProperty('sources', [{ type: 'url', url: page }]);
    } else expect(call.action).not.toHaveProperty('sources');
    const feedback = inputs[1]!.input.find(item => item.type === 'function_call_output')!;
    expect(feedback.output).toContain(failed ? 'Image search denied' : 'https://cdn.test/two.jpg');
    expect(feedback.output).not.toContain('No caption requested');
    if (!failed) expect(feedback.output).toContain('Image: https://cdn.test/four.jpg');
    expect(feedback.output).not.toMatch(/not a page|data:,invalid|#preview/);
    expect(await env.repo.webSearchUsage.listAll()).toMatchObject([{ action: 'search', requests: 1 }]);
  });

  it.each(['search_query', 'image_query'])('validates whitespace per query and bills only the valid sibling for %s', async field => {
    const { env, model } = await searchEnv();
    const { inputs, onGenerate } = searchTurns(JSON.stringify({ [field]: [{ q: 'ok' }, { q: '  ' }] }));
    const queries: string[] = [];
    const { response, bodyText } = await withStubResponses({ onGenerate }, async () =>
      await withMockedTavily(q => queries.push(q), async () => await invokeHttpEntry(getCompiledHttpRoute('openaiResponses'), env, {
        body: { model, input: 'Search', tools: [{ type: 'web_search', search_content_types: ['text', 'image'] }] },
      })));
    expect(response.status, bodyText).toBe(200);
    expect(queries).toEqual(['ok']);
    expect(inputs[1]?.input).toContainEqual(expect.objectContaining({ type: 'function_call_output', output: expect.stringContaining('Search query must not be empty') }));
    expect(await env.repo.webSearchUsage.listAll()).toMatchObject([{ action: 'search', requests: 1 }]);
  });

  it.each([
    { types: undefined, commands: { image_query: [{ q: 'photo' }] }, message: 'search_content_types' },
    { types: ['text'], commands: { image_query: [{}] }, message: 'search_content_types' },
    { types: ['text'], commands: { image_query: false }, message: 'search_content_types' },
    { types: ['image'], commands: { image_query: false }, message: 'array of objects' },
    { types: ['image'], commands: { image_query: [{ q: 'ok' }, {}] }, message: 'ambiguous' },
    { types: ['text', 'image'], commands: { search_query: [{ q: 'ok' }], image_query: false }, message: 'ambiguous' },
    { types: ['text', 'image'], commands: { search_query: [{ q: 'ok' }, {}], image_query: null }, message: 'ambiguous' },
    { types: ['image'], commands: { search_query: [{ q: 'text' }] }, message: 'search_content_types' },
    { types: ['image'], commands: { image_query: [] }, message: 'Malformed arguments' },
    { types: ['image'], commands: { image_query: [{ q: '' }] }, message: 'missing required argument' },
    { types: ['image'], commands: { image_query: [{ q: 'x'.repeat(1001) }] }, message: 'at most 1000' },
    { types: ['text', 'image'], commands: { image_query: [{ q: 'photo' }], open: [{ ref_id: 'https://site.test' }] }, message: 'ambiguous' },
  ])('does not dispatch or bill $commands with content types $types', async ({ types, commands, message }) => {
    const { env, model } = await searchEnv();
    const { inputs, onGenerate } = searchTurns(JSON.stringify(commands));
    const fetch = vi.fn(() => Response.json({ results: [] }));
    const { response, bodyText } = await withStubResponses({ onGenerate }, async () =>
      await withMockedFetch(fetch, async () => await invokeHttpEntry(getCompiledHttpRoute('openaiResponses'), env, {
        body: { model, input: 'Search', tools: [{ type: 'web_search', search_content_types: types }] },
      })));
    expect(response.status, bodyText).toBe(200);
    if (types === undefined) expect(inputs[0]?.tools?.[0]).not.toHaveProperty('parameters.properties.image_query');
    expect(inputs[1]?.input).toContainEqual(expect.objectContaining({ type: 'function_call_output', output: expect.stringContaining(message) }));
    expect(fetch).not.toHaveBeenCalled();
    expect(await env.repo.webSearchUsage.listAll()).toEqual([]);
  });

  it.each([
    { search_content_types: [] }, { search_content_types: 'image' },
    { image_settings: { max_results: 0 } }, { image_settings: { max_results: 1.5 } }, { image_settings: { caption: 'yes' } },
  ])('rejects invalid search settings %j before model dispatch', async settings => {
    const { env, model } = await searchEnv();
    const { inputs, onGenerate } = searchTurns('{}');
    const fetch = vi.fn(() => Response.json({ results: [] }));
    const { response, bodyText } = await withStubResponses({ onGenerate }, async () =>
      await withMockedFetch(fetch, async () => await invokeHttpEntry(getCompiledHttpRoute('openaiResponses'), env, {
        body: { model, input: 'Search', tools: [{ type: 'web_search', search_content_types: ['image'], ...settings }] },
      })));
    expect(response.status, bodyText).toBe(400);
    expect(inputs).toHaveLength(0);
    expect(fetch).not.toHaveBeenCalled();
    expect(await env.repo.webSearchUsage.listAll()).toEqual([]);
  });

  it.each([
    { commands: { search_query: [{ q: 'alpha query' }] }, forward: true },
    { commands: { image_query: [{ q: 'photo' }], open: null }, forward: true },
    { commands: { image_query: [], extension: { query: 'future' } }, forward: true },
    { commands: { image_query: [], open: null, response_length: 'short' }, forward: false },
  ])('runs Alpha only for non-empty search commands and returns feedback for $commands', async ({ commands, forward }) => {
    const { env, model } = await searchEnv(true);
    const { inputs, onGenerate } = searchTurns(JSON.stringify(commands));
    const readConfig = vi.spyOn(env.repo.webSearchConfig, 'get');
    const forwarded: unknown[] = [];
    const { response, bodyText } = await withStubResponses({
      onGenerate,
      onAlphaSearch: async (req, scope) => {
        forwarded.push(req.payload.commands);
        expect(scope.services.dump).toBeNull();
        return {
          response: operationOk({ status: 200, headers: [['content-type', 'application/json']] }, { kind: 'json', value: { output: 'Alpha Hit' } }),
        };
      },
    }, async () => await invokeHttpEntry(getCompiledHttpRoute('openaiResponses'), env, {
      body: { model, tools: [{ type: 'web_search' }], input: 'Search' },
    }));
    expect(response.status, bodyText).toBe(200);
    expect(forwarded).toEqual(forward ? [commands] : []);
    if (!forward) expect(readConfig).not.toHaveBeenCalled();
    expect(inputs[1]?.input).toContainEqual(expect.objectContaining({
      type: 'function_call_output', output: forward ? 'Alpha Hit' : expect.stringContaining('Malformed arguments'),
    }));
    expect(await env.repo.webSearchUsage.listAll()).toEqual([]);
  });

  it('dispatches image_generation via producer.run(imageGenerations) with subRequestServices (dump === null) and folds output into round 2', async () => {
    const env = createTestPipelineEnv();
    await seedUpstreamModel(env.repo, {
      model: {
        id: 'gpt-img',
        options: stubUpstreamOptions({ openaiResponsesImageGeneration: 'shim' }),
      },
      extraModels: [
        {
          id: 'gpt-image-1',
          kind: 'generation',
          endpoints: { openaiImagesGenerations: {} },
        },
      ],
    });

    const observedImageRequests: { readonly modelId: string; readonly prompt: string; readonly dump: unknown }[] = [];
    let round = 0;
    const { response, bodyText } = await withStubResponses({
      onGenerate: async () => {
        round += 1;
        if (round === 1) {
          return {
            response: {
              kind: 'events',
              events: makeFunctionCallTurnEvents({
                model: 'gpt-img',
                callId: 'call_img_1',
                itemId: 'fc_img_1',
                name: 'image_generation',
                argumentsJson: JSON.stringify({ prompt: 'a minimalist lighthouse', action: 'generate' }),
              }).map(e => ok(e)),
            },
          };
        }
        return {
          response: {
            kind: 'events',
            events: makeSimpleResponseEvents({ model: 'gpt-img', text: 'Here is your lighthouse.' }).map(e => ok(e)),
          },
        };
      },
      onImageGenerations: async (req, scope) => {
        observedImageRequests.push({
          modelId: req.model.id,
          prompt: req.payload.prompt,
          dump: scope.services.dump,
        });
        return {
          response: operationOk({ status: 200, headers: [['content-type', 'application/json']] }, {
            created: 1_700_000_000,
            data: [{ b64_json: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' }],
          }),
        };
      },
    }, async () => await invokeHttpEntry(getCompiledHttpRoute('openaiResponses'), env, {
      body: {
        model: 'gpt-img',
        stream: false,
        tools: [{ type: 'image_generation', model: 'gpt-image-1' }],
        input: 'Draw a lighthouse',
      },
    }));

    expect(response.status, bodyText).toBe(200);
    expect(observedImageRequests).toEqual([
      { modelId: 'gpt-image-1', prompt: 'a minimalist lighthouse', dump: null },
    ]);
    const parsed = JSON.parse(bodyText) as { output: { type: string; result?: string }[] };
    const imageItem = parsed.output.find(i => i.type === 'image_generation_call');
    expect(imageItem?.result).toBeTypeOf('string');
  });

  it('streams progressive partial_image frames and records sub-request usage when partial_images > 0', async () => {
    const env = createTestPipelineEnv();
    await seedUpstreamModel(env.repo, {
      model: {
        id: 'gpt-img-partials',
        options: stubUpstreamOptions({ openaiResponsesImageGeneration: 'shim' }),
      },
      extraModels: [
        {
          id: 'gpt-image-stream',
          kind: 'generation',
          endpoints: { openaiImagesGenerations: {} },
        },
      ],
    });

    const seenImagePayloads: OpenAIImagesGenerationsPayload[] = [];
    let round = 0;
    const { response, bodyText, bg } = await withStubResponses({
      onGenerate: async () => {
        round += 1;
        if (round === 1) {
          return {
            response: {
              kind: 'events',
              events: makeFunctionCallTurnEvents({
                model: 'gpt-img-partials',
                callId: 'call_img_stream',
                itemId: 'fc_img_stream',
                name: 'image_generation',
                argumentsJson: JSON.stringify({ prompt: 'a glowing prism' }),
              }).map(e => ok(e)),
            },
          };
        }
        return {
          response: {
            kind: 'events',
            events: makeSimpleResponseEvents({ model: 'gpt-img-partials', text: 'Done!' }).map(e => ok(e)),
          },
        };
      },
      onImageGenerations: async (req, scope) => {
        seenImagePayloads.push(req.payload);
        const stream = createStream<Result<OpenAIImagesStreamItem, OperationStreamError>>(scope, () => (async function* () {
          const p0 = { type: 'image_generation.partial_image', partial_image_index: 0, b64_json: 'PARTIAL_0', output_format: 'png' };
          const p1 = { type: 'image_generation.partial_image', partial_image_index: 1, b64_json: 'PARTIAL_1', output_format: 'png' };
          const done = {
            type: 'image_generation.completed',
            b64_json: 'FINAL_IMAGE_B64',
            output_format: 'png',
            size: '1024x1024',
            usage: { input_tokens: 15, output_tokens: 40 },
          };
          yield ok({ frame: sseFrame(JSON.stringify(p0), 'image_generation.partial_image'), event: p0 });
          yield ok({ frame: sseFrame(JSON.stringify(p1), 'image_generation.partial_image'), event: p1 });
          yield ok({ frame: sseFrame(JSON.stringify(done), 'image_generation.completed'), event: done });
        })());
        return {
          response: operationOk({ status: 200, headers: [['content-type', 'text/event-stream']] }, stream),
        };
      },
    }, async () => await invokeHttpEntry(getCompiledHttpRoute('openaiResponses'), env, {
      body: {
        model: 'gpt-img-partials',
        stream: true,
        tools: [{ type: 'image_generation', model: 'gpt-image-stream', partial_images: 2 }],
        input: 'Draw a glowing prism',
      },
    }));
    await Promise.allSettled(bg);

    expect(response.status, bodyText).toBe(200);
    expect(seenImagePayloads).toHaveLength(1);
    expect(seenImagePayloads[0]).toMatchObject({
      stream: true,
      partial_images: 2,
      prompt: 'a glowing prism',
    });

    const frames = parseSseEvents(bodyText);
    const partialFrames = frames
      .filter(f => f.event === 'response.image_generation_call.partial_image')
      .map(f => JSON.parse(f.data) as { partial_image_index: number; partial_image_b64: string; output_format: string });
    expect(partialFrames).toEqual([
      expect.objectContaining({ partial_image_index: 0, partial_image_b64: 'PARTIAL_0', output_format: 'png' }),
      expect.objectContaining({ partial_image_index: 1, partial_image_b64: 'PARTIAL_1', output_format: 'png' }),
    ]);

    const completedFrame = frames.find(f => f.event === 'response.completed');
    expect(completedFrame).toBeDefined();
    const completedPayload = JSON.parse(completedFrame!.data) as {
      response: { output: { type: string; status?: string; result?: string }[] };
    };
    expect(completedPayload.response.output.find(i => i.type === 'image_generation_call')).toMatchObject({
      status: 'completed',
      result: 'FINAL_IMAGE_B64',
    });

    const imageUsageRows = (await env.repo.usage.listAll()).filter(row => row.model === 'gpt-image-stream');
    expect(imageUsageRows).toHaveLength(1);
    expect(imageUsageRows[0]!.metrics.find(m => m.metric === 'input_tokens')?.quantity).toBe('15');
    expect(imageUsageRows[0]!.metrics.find(m => m.metric === 'output_tokens')?.quantity).toBe('40');
  });

  it.each(['panic', 'transport'] as const)('closes a search follow-up stream cleanly on a model %s failure', async failure => {
    const { env, model } = await searchEnv();
    const { inputs, onGenerate } = searchTurns(JSON.stringify({ search_query: [{ q: 'Floway' }] }));
    const cause = new Error(`follow-up ${failure}`);
    const { response, bodyText } = await withStubResponses({
      onGenerate: async (req, scope) => {
        if (inputs.length === 0) return await onGenerate(req, scope);
        if (failure === 'panic') throw cause;
        return { response: { kind: 'error', error: transportError(cause).error } };
      },
    }, async () => await withMockedTavily(() => {}, async () =>
      await invokeHttpEntry(getCompiledHttpRoute('openaiResponses'), env, {
        body: { model, stream: true, input: 'Search', tools: [{ type: 'web_search' }] },
      })));

    // The first round has already flushed the HTTP headers.
    expect(response.status).toBe(200);
    const frames = parseSseEvents(bodyText);
    const error = frames.find(f => f.event === 'error')?.data;
    expect(error).toContain(cause.message);
    expect(error).not.toContain('uncancelled');
    expect(frames.some(f => f.event === 'response.failed')).toBe(true);
    expect(frames.some(f => f.event === 'response.completed')).toBe(false);
    expect(frames.at(-1)?.data).toBe('[DONE]');
  });

  it.each([
    {
      label: 'local 404 missing image model -> model_not_found',
      imageModel: 'missing-image-model',
      expectedCode: 'model_not_found' as string | null,
    },
    {
      label: 'local 400 unsupported image model -> model_not_supported',
      imageModel: 'edits-only-image-model',
      expectedCode: 'model_not_supported' as string | null,
    },
    {
      label: 'upstream 400 without error code -> null',
      imageModel: 'gpt-image-err',
      upstreamStatus: 400,
      expectedCode: null as string | null,
    },
    {
      label: 'upstream 503 without error code -> server_error',
      imageModel: 'gpt-image-err',
      upstreamStatus: 503,
      expectedCode: 'server_error' as string | null,
    },
  ])('maps image_generation sub-request failures without synthesizing upstream_status ($label)', async scenario => {
    const env = createTestPipelineEnv();
    await seedUpstreamModel(env.repo, {
      model: {
        id: 'gpt-img-err-host',
        options: stubUpstreamOptions({ openaiResponsesImageGeneration: 'shim' }),
      },
      extraModels: [
        {
          id: 'edits-only-image-model',
          kind: 'generation',
          endpoints: { openaiImagesEdits: {} },
        },
        {
          id: 'gpt-image-err',
          kind: 'generation',
          endpoints: { openaiImagesGenerations: {} },
        },
      ],
    });

    let round = 0;
    const { response, bodyText } = await withStubResponses({
      onGenerate: async () => {
        round += 1;
        if (round === 1) {
          return {
            response: {
              kind: 'events',
              events: makeFunctionCallTurnEvents({
                model: 'gpt-img-err-host',
                callId: 'call_img_err',
                itemId: 'fc_img_err',
                name: 'image_generation',
                argumentsJson: JSON.stringify({ prompt: 'test image failure' }),
              }).map(e => ok(e)),
            },
          };
        }
        return {
          response: {
            kind: 'events',
            events: makeSimpleResponseEvents({ model: 'gpt-img-err-host', text: 'Handled error.' }).map(e => ok(e)),
          },
        };
      },
      ...(scenario.upstreamStatus !== undefined
        ? {
            onImageGenerations: async () => ({
              response: err({
                kind: 'raw',
                head: { status: scenario.upstreamStatus!, headers: [['content-type', 'text/plain']] },
                body: { kind: 'text', text: 'backend failed' },
              }),
            }),
          }
        : {}),
    }, async () => await invokeHttpEntry(getCompiledHttpRoute('openaiResponses'), env, {
      body: {
        model: 'gpt-img-err-host',
        stream: false,
        tools: [{ type: 'image_generation', model: scenario.imageModel }],
        input: 'Generate an image',
      },
    }));

    expect(response.status, bodyText).toBe(200);
    const parsed = JSON.parse(bodyText) as {
      output: { type: string; status?: string; error?: { code: string | null; message: string } }[];
    };
    const imageItem = parsed.output.find(item => item.type === 'image_generation_call');
    expect(imageItem).toBeDefined();
    expect(imageItem!.status).toBe('failed');
    expect(imageItem!.error?.code).toBe(scenario.expectedCode);
  });

  it('converges image_generation sub-request transport failure into a failed image_generation_call and lets round 2 recover', async () => {
    const env = createTestPipelineEnv();
    await seedUpstreamModel(env.repo, {
      model: {
        id: 'gpt-img-transport',
        options: stubUpstreamOptions({ openaiResponsesImageGeneration: 'shim' }),
      },
      extraModels: [
        {
          id: 'gpt-image-transport',
          kind: 'generation',
          endpoints: { openaiImagesGenerations: {} },
        },
      ],
    });

    const seenRounds: CanonicalOpenAIResponsesPayload<TextValue>[] = [];
    const { response, bodyText } = await withStubResponses({
      onGenerate: async ({ payload }) => {
        seenRounds.push(payload);
        if (seenRounds.length === 1) {
          return {
            response: {
              kind: 'events',
              events: makeFunctionCallTurnEvents({
                model: 'gpt-img-transport',
                callId: 'call_img_transport',
                itemId: 'fc_img_transport',
                name: 'image_generation',
                argumentsJson: JSON.stringify({ prompt: 'stormy lighthouse' }),
              }).map(e => ok(e)),
            },
          };
        }
        return {
          response: {
            kind: 'events',
            events: makeSimpleResponseEvents({
              model: 'gpt-img-transport',
              text: 'Image service was temporarily unreachable.',
            }).map(e => ok(e)),
          },
        };
      },
      onImageGenerations: async () => ({
        response: transportError(new Error('image upstream socket hang up')),
      }),
    }, async () => await invokeHttpEntry(getCompiledHttpRoute('openaiResponses'), env, {
      body: {
        model: 'gpt-img-transport',
        stream: false,
        tools: [{ type: 'image_generation', model: 'gpt-image-transport' }],
        input: 'Draw a stormy lighthouse',
      },
    }));

    expect(response.status, bodyText).toBe(200);
    expect(seenRounds).toHaveLength(2);
    const fnOutput = seenRounds[1]!.input.find(
      item => item.type === 'function_call_output' && item.call_id === 'call_img_transport',
    );
    expect(fnOutput).toBeDefined();
    expect(JSON.parse(String(fnOutput!.type === 'function_call_output' ? fnOutput!.output : ''))).toEqual({
      ok: false,
      error: {
        type: 'server_error',
        code: 'server_error',
        message: 'image upstream socket hang up',
        retryable: true,
      },
    });

    const parsed = JSON.parse(bodyText) as {
      output: { type: string; status?: string; result?: string | null; error?: { type: string; code: string | null; message: string } }[];
    };
    expect(parsed.output.find(item => item.type === 'image_generation_call')).toMatchObject({
      status: 'failed',
      result: null,
      error: {
        type: 'server_error',
        code: 'server_error',
        message: 'image upstream socket hang up',
      },
    });
    expect(parsed.output.some(item => item.type === 'message')).toBe(true);
  });

  it('converges image_generation prepareEditRequest transcode throw into a failed image_generation_call and lets round 2 recover', async () => {
    const baseEnv = createTestPipelineEnv();
    const env = {
      ...baseEnv,
      bindings: {
        ...baseEnv.bindings,
        imageProcessor: {
          ...baseEnv.bindings.imageProcessor,
          compressToWebp: async () => {
            throw new Error('webp transcode failed');
          },
        },
      },
    };
    await seedUpstreamModel(env.repo, {
      model: {
        id: 'gpt-img-edit-transcode',
        options: stubUpstreamOptions({ openaiResponsesImageGeneration: 'shim' }),
      },
      extraModels: [
        {
          id: 'gpt-image-edit',
          kind: 'generation',
          endpoints: { openaiImagesEdits: {} },
        },
      ],
    });

    const tinyGifDataUrl = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
    let editCalls = 0;
    const seenRounds: CanonicalOpenAIResponsesPayload<TextValue>[] = [];
    const { response, bodyText } = await withStubResponses({
      onGenerate: async ({ payload }) => {
        seenRounds.push(payload);
        if (seenRounds.length === 1) {
          return {
            response: {
              kind: 'events',
              events: makeFunctionCallTurnEvents({
                model: 'gpt-img-edit-transcode',
                callId: 'call_img_edit_transcode',
                itemId: 'fc_img_edit_transcode',
                name: 'image_generation',
                argumentsJson: JSON.stringify({ prompt: 'recolor the gif' }),
              }).map(e => ok(e)),
            },
          };
        }
        return {
          response: {
            kind: 'events',
            events: makeSimpleResponseEvents({
              model: 'gpt-img-edit-transcode',
              text: 'Could not transcode the source image.',
            }).map(e => ok(e)),
          },
        };
      },
      onImageEdits: async () => {
        editCalls += 1;
        return {
          response: operationOk({ status: 200, headers: [['content-type', 'application/json']] }, {
            created: 1_700_000_000,
            data: [{ b64_json: '' }],
          }),
        };
      },
    }, async () => await invokeHttpEntry(getCompiledHttpRoute('openaiResponses'), env, {
      body: {
        model: 'gpt-img-edit-transcode',
        stream: false,
        tools: [{ type: 'image_generation', model: 'gpt-image-edit', action: 'edit' }],
        input: [
          {
            type: 'message',
            role: 'user',
            content: [
              { type: 'input_text', text: 'Recolor this gif' },
              { type: 'input_image', image_url: tinyGifDataUrl },
            ],
          },
        ],
      },
    }));

    expect(response.status, bodyText).toBe(200);
    expect(editCalls).toBe(0);
    expect(seenRounds).toHaveLength(2);
    const fnOutput = seenRounds[1]!.input.find(
      item => item.type === 'function_call_output' && item.call_id === 'call_img_edit_transcode',
    );
    expect(fnOutput).toBeDefined();
    expect(JSON.parse(String(fnOutput!.type === 'function_call_output' ? fnOutput!.output : ''))).toEqual({
      ok: false,
      error: {
        type: 'server_error',
        code: 'server_error',
        message: 'webp transcode failed',
        retryable: true,
      },
    });

    const parsed = JSON.parse(bodyText) as {
      output: { type: string; status?: string; result?: string | null; error?: { type: string; code: string | null; message: string } }[];
    };
    expect(parsed.output.find(item => item.type === 'image_generation_call')).toMatchObject({
      status: 'failed',
      result: null,
      error: {
        type: 'server_error',
        code: 'server_error',
        message: 'webp transcode failed',
      },
    });
    expect(parsed.output.some(item => item.type === 'message')).toBe(true);
  });

  it.each([
    {
      label: 'transport failure',
      failAlpha: () => transportError(new Error('alpha search TCP reset')),
      expectedDetail: 'alpha search TCP reset',
    },
    {
      label: 'HTTP 500 response',
      failAlpha: () => err({
        kind: 'raw' as const,
        head: { status: 500, headers: [['content-type', 'text/plain']] as const },
        body: { kind: 'text' as const, text: 'alpha search backend 500' },
      }),
      expectedDetail: 'alpha search backend 500',
    },
  ])('converges web_search alpha-search sub-request $label into a failed web_search_call and lets round 2 recover', async scenario => {
    const { env, model } = await searchEnv(true);
    const { inputs, onGenerate } = searchTurns(JSON.stringify({ search_query: [{ q: 'Floway' }] }));
    const { response, bodyText } = await withStubResponses({
      onGenerate,
      onAlphaSearch: async () => ({ response: scenario.failAlpha() }),
    }, async () => await invokeHttpEntry(getCompiledHttpRoute('openaiResponses'), env, {
      body: { model, stream: true, tools: [{ type: 'web_search' }], input: 'Search' },
    }));
    expect(response.status, bodyText).toBe(200);
    expect(inputs[1]?.input).toContainEqual(expect.objectContaining({
      type: 'function_call_output', call_id: 'call_search', output: expect.stringContaining(scenario.expectedDetail),
    }));
    const frames = parseSseEvents(bodyText);
    expect(frames.some(f => f.event === 'response.web_search_call.completed')).toBe(true);
    const terminal = frames.find(f => f.event === 'response.completed')!;
    const { response: result } = JSON.parse(terminal.data) as { response: OpenAIResponsesResultEx };
    expect(result.output.find(item => item.type === 'web_search_call')).toMatchObject({
      status: 'failed', action: { type: 'search', query: 'Floway' },
    });
    expect(result.output.at(-1)?.type).toBe('message');
  });

  it('marks a thrown search failure with its action and lets the model recover', async () => {
    const { env, model } = await searchEnv();
    const { inputs, onGenerate } = searchTurns(JSON.stringify({ search_query: [{ q: 'Floway' }] }));
    vi.spyOn(env.services.localWebSearch, 'createSession').mockReturnValue({
      execute: async () => { throw new Error('search backend crashed'); },
    });
    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    try {
      const result = await withStubResponses({ onGenerate }, async () => {
        const call = host.run(getCompiledHttpRoute('openaiResponses').entry, {
          'inbound.http.url': 'https://gateway.test/v1/responses',
          'inbound.http.method': 'POST',
          'inbound.http.headers': [['content-type', 'application/json']],
          'inbound.http.raw': rawHttpBodyFromInboundBody(host, {
            kind: 'json',
            value: { model, input: 'Search', tools: [{ type: 'web_search' }] },
          }),
        }, env.services);
        try {
          return await call;
        } finally {
          host.cancel(call);
        }
      });
      await host.drainBackground();
      const { head, body } = result['inbound.http.response'];
      expect(head.status).toBe(200);
      if (!(body instanceof Uint8Array)) throw new Error('Expected a buffered JSON response');
      const { output } = JSON.parse(new TextDecoder().decode(body)) as OpenAIResponsesResultEx;
      expect(output.find(item => item.type === 'web_search_call')).toMatchObject({
        status: 'failed', action: { type: 'search', query: 'Floway' },
      });
      expect(output.at(-1)?.type).toBe('message');
      expect(inputs[1]?.input).toContainEqual(expect.objectContaining({
        type: 'function_call_output', call_id: 'call_search', output: expect.stringContaining('search backend crashed'),
      }));
    } finally {
      host.close();
    }
  });

  it('deduplicates shared LazyText blobs across image_generation edit sources and unspills LazyText revised_prompt', async () => {
    const db = await createSqliteTestDb();
    const files = new MemoryFileStore();
    const repo = new SqlRepo(db, files);
    const apiKey = makeTestApiKey({ id: 'key_img_lazy', key: 'sk-img-lazy', serverSecret: '55'.repeat(32) });
    await repo.apiKeys.save(apiKey);
    await repo.clientSettings.save('key', apiKey.id, { openaiResponsesRetentionSeconds: 86400 });
    await seedUpstreamModel(repo, {
      model: {
        id: 'gpt-img-lazy',
        endpoints: { openaiResponses: {} },
        options: stubUpstreamOptions({ openaiResponsesImageGeneration: 'shim' }),
      },
    });

    const pngBytes = new Uint8Array(36 * 1024);
    pngBytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    for (let i = 8; i < pngBytes.length; i++) pngBytes[i] = (i * 19 + 7) & 0xff;
    const largeImageUrl = `data:image/png;base64,${encodeBase64(pngBytes)}`;
    const revisedPromptText = `A detailed sunset over alpine peaks\n${'prompt-detail-line '.repeat(2_000)}`;

    const contentHasher = createOpenAIResponsesContentHasher(apiKey.serverSecret);
    const refreshedAt = quantizeOpenAIResponsesRefreshedAt(Date.now());
    const imgItem = {
      type: 'message',
      id: 'msg_lazy_img',
      role: 'user',
      content: [{ type: 'input_image', image_url: largeImageUrl }],
    };
    const priorCallItem = {
      type: 'image_generation_call',
      id: 'ig_prior_lazy',
      status: 'completed',
      result: null,
      revised_prompt: revisedPromptText,
    };
    await repo.openaiResponsesItems.insertMany([
      {
        id: 'msg_lazy_img',
        apiKeyId: apiKey.id,
        payload: { item: imgItem },
        itemHash: contentHasher.hashValue(imgItem),
        refreshedAt,
      },
      {
        id: 'ig_prior_lazy',
        apiKeyId: apiKey.id,
        payload: { item: priorCallItem },
        itemHash: contentHasher.hashValue(priorCallItem),
        refreshedAt,
      },
    ], 0);
    await repo.openaiResponsesSnapshots.insert({
      id: 'resp_prior_lazy',
      apiKeyId: apiKey.id,
      // Reference `msg_lazy_img` twice so two hydrated `input_image` parts share one blob `fileKey`.
      itemIds: ['msg_lazy_img', 'msg_lazy_img', 'ig_prior_lazy'],
      refreshedAt,
    });
    expect((await db.prepare('SELECT COUNT(*) AS count FROM responses_item_blobs').first<{ count: number }>())?.count).toBe(2);

    const makeEnv = () => createTestPipelineEnv({
      auth: {
        apiKey,
        clientSettings: resolveClientSettings({ key: { openaiResponsesRetentionSeconds: 86400 } }),
      },
      repo,
      fileStore: files,
    });

    const getSpy = vi.spyOn(files, 'get');
    const getStreamSpy = vi.spyOn(files, 'getStream');
    let forwardedWithTool: CanonicalOpenAIResponsesPayload<TextValue> | undefined;
    const withToolRes = await withStubResponses({
      onGenerate: async ({ payload }) => {
        forwardedWithTool = payload;
        return {
          response: {
            kind: 'events',
            events: makeSimpleResponseEvents({ model: 'gpt-img-lazy', text: 'done' }).map(e => ok(e)),
          },
        };
      },
    }, async () => await invokeHttpEntry(getCompiledHttpRoute('openaiResponses'), makeEnv(), {
      body: {
        model: 'gpt-img-lazy',
        stream: false,
        store: false,
        previous_response_id: 'resp_prior_lazy',
        tools: [{ type: 'image_generation', action: 'edit' }],
        input: 'Edit this',
      },
    }));
    expect(withToolRes.response.status, withToolRes.bodyText).toBe(200);
    // Spilled image sources stay lazy (0 get / 0 getStream reads when the tool is not invoked);
    // only `revised_prompt` is unspilled.
    expect(getSpy).toHaveBeenCalledTimes(1);
    expect(getStreamSpy).toHaveBeenCalledTimes(0);
    const synthesizedCall = forwardedWithTool!.input.find(item => item.type === 'function_call');
    expect(synthesizedCall?.type).toBe('function_call');
    if (synthesizedCall?.type === 'function_call') {
      expect(JSON.parse(synthesizedCall.arguments)).toEqual({ prompt: revisedPromptText });
    }

    // Replay-only turn (no hosted image_generation tool) still unspills `revised_prompt` without reading input images.
    getSpy.mockClear();
    getStreamSpy.mockClear();
    let forwardedReplayOnly: CanonicalOpenAIResponsesPayload<TextValue> | undefined;
    const replayOnlyRes = await withStubResponses({
      onGenerate: async ({ payload }) => {
        forwardedReplayOnly = payload;
        return {
          response: {
            kind: 'events',
            events: makeSimpleResponseEvents({ model: 'gpt-img-lazy', text: 'done' }).map(e => ok(e)),
          },
        };
      },
    }, async () => await invokeHttpEntry(getCompiledHttpRoute('openaiResponses'), makeEnv(), {
      body: {
        model: 'gpt-img-lazy',
        stream: false,
        store: false,
        previous_response_id: 'resp_prior_lazy',
        input: 'Continue without image tool',
      },
    }));
    expect(replayOnlyRes.response.status, replayOnlyRes.bodyText).toBe(200);
    expect(getSpy).toHaveBeenCalledTimes(1);
    expect(getStreamSpy).toHaveBeenCalledTimes(0);
    const replayCall = forwardedReplayOnly!.input.find(item => item.type === 'function_call');
    expect(replayCall?.type).toBe('function_call');
    if (replayCall?.type === 'function_call') {
      expect(JSON.parse(replayCall.arguments)).toEqual({ prompt: revisedPromptText });
    }
  });

  it('streams spilled PNG/JPEG/WEBP LazyText images via header-prefix sniff into multipart and ChatGPT JSON edits without fileStore.get, while transcoding GIFs', async () => {
    const db = await createSqliteTestDb();
    const files = new MemoryFileStore();
    const repo = new SqlRepo(db, files);
    const apiKey = makeTestApiKey({ id: 'key_img_stream', key: 'sk-img-stream', serverSecret: '66'.repeat(32) });
    await repo.apiKeys.save(apiKey);
    await repo.clientSettings.save('key', apiKey.id, { openaiResponsesRetentionSeconds: 86400 });
    await seedUpstreamModel(repo, {
      model: {
        id: 'gpt-img-stream',
        endpoints: { openaiResponses: {} },
        options: stubUpstreamOptions({ openaiResponsesImageGeneration: 'shim' }),
      },
      extraModels: [
        {
          id: 'gpt-image-2',
          kind: 'generation',
          endpoints: { openaiImagesEdits: {} },
        },
      ],
    });

    const makeImageBytes = (header: readonly number[], size: number, seed: number): Uint8Array => {
      const bytes = new Uint8Array(size);
      bytes.set(header, 0);
      for (let i = header.length; i < size; i += 1) bytes[i] = (i * 17 + seed) & 0xff;
      return bytes;
    };
    const pngBytes = makeImageBytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 40 * 1024, 1);
    const jpegBytes = makeImageBytes([0xff, 0xd8, 0xff, 0xe0], 40 * 1024, 2);
    const webpBytes = makeImageBytes(
      [0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50],
      40 * 1024,
      3,
    );
    const gifBytes = makeImageBytes([0x47, 0x49, 0x46, 0x38, 0x39, 0x61], 40 * 1024, 4);
    const revisedPromptText = `Alpine studio photo\n${'detail-segment '.repeat(2_400)}`;

    const contentHasher = createOpenAIResponsesContentHasher(apiKey.serverSecret);
    const refreshedAt = quantizeOpenAIResponsesRefreshedAt(Date.now());

    const pngMsg = {
      type: 'message',
      id: 'msg_png',
      role: 'user',
      content: [{ type: 'input_image', image_url: `data:image/png;base64,${encodeBase64(pngBytes)}` }],
    };
    // Historical image_generation_call with omitted output_format and JPEG magic bytes.
    const jpegHistoryCall = {
      type: 'image_generation_call',
      id: 'ig_hist_jpeg',
      status: 'completed',
      result: encodeBase64(jpegBytes),
      revised_prompt: revisedPromptText,
    };
    // Historical image_generation_call with WEBP magic bytes.
    const webpHistoryCall = {
      type: 'image_generation_call',
      id: 'ig_hist_webp',
      status: 'completed',
      result: encodeBase64(webpBytes),
      revised_prompt: 'Prior webp prompt',
    };
    const gifMsg = {
      type: 'message',
      id: 'msg_gif',
      role: 'user',
      content: [{ type: 'input_image', image_url: `data:image/gif;base64,${encodeBase64(gifBytes)}` }],
    };

    await repo.openaiResponsesItems.insertMany([
      { id: 'msg_png', apiKeyId: apiKey.id, payload: { item: pngMsg }, itemHash: contentHasher.hashValue(pngMsg), refreshedAt },
      { id: 'ig_hist_jpeg', apiKeyId: apiKey.id, payload: { item: jpegHistoryCall }, itemHash: contentHasher.hashValue(jpegHistoryCall), refreshedAt },
      { id: 'ig_hist_webp', apiKeyId: apiKey.id, payload: { item: webpHistoryCall }, itemHash: contentHasher.hashValue(webpHistoryCall), refreshedAt },
      { id: 'msg_gif', apiKeyId: apiKey.id, payload: { item: gifMsg }, itemHash: contentHasher.hashValue(gifMsg), refreshedAt },
    ], 0);
    await repo.openaiResponsesSnapshots.insert({
      id: 'resp_lazy_supported',
      apiKeyId: apiKey.id,
      // Duplicate `msg_png` verifies header-sniff deduplication across repeated refs.
      itemIds: ['msg_png', 'msg_png', 'ig_hist_jpeg', 'ig_hist_webp'],
      refreshedAt,
    });
    await repo.openaiResponsesSnapshots.insert({
      id: 'resp_lazy_gif',
      apiKeyId: apiKey.id,
      // Duplicate `msg_gif` verifies transcode deduplication across repeated refs.
      itemIds: ['msg_gif', 'msg_gif'],
      refreshedAt,
    });

    const fullGetKeys: string[] = [];
    const rangedGetCalls: Array<{ readonly key: string; readonly offset: number; readonly length: number }> = [];
    const baseGet = files.get.bind(files);
    const trackedFiles = {
      put: files.put.bind(files),
      putStream: files.putStream.bind(files),
      deleteKeys: files.deleteKeys.bind(files),
      get: async (key: string, range?: { readonly offset: number; readonly length: number }) => {
        if (range === undefined) fullGetKeys.push(key);
        else rangedGetCalls.push({ key, offset: range.offset, length: range.length });
        return range === undefined ? await baseGet(key) : await baseGet(key, range);
      },
      getStream: files.getStream.bind(files),
    };

    const transcodeSpy = vi.fn(async (input: Uint8Array) => {
      const webpOut = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x0c, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, ...input.subarray(0, 16)]);
      return webpOut;
    });

    const makeEnv = () => {
      const base = createTestPipelineEnv({
        auth: {
          apiKey,
          clientSettings: resolveClientSettings({ key: { openaiResponsesRetentionSeconds: 86400 } }),
        },
        repo,
        fileStore: trackedFiles,
      });
      return {
        ...base,
        bindings: {
          ...base.bindings,
          imageProcessor: { compressToWebp: transcodeSpy },
        },
      };
    };

    // 1. Supported spilled PNG, JPEG, and WEBP sources stay lazy across multipart and ChatGPT JSON edits.
    let capturedEditRequest: OpenAIImagesEditsRequest | undefined;
    let sniffRecordsSnapshot: Array<{ readonly key: string; readonly offset: number; readonly length: number }> = [];
    let streamedFormFiles: { name: string; type: string; bytes: Uint8Array }[] = [];
    let chatgptJsonPayload: Record<string, unknown> | undefined;
    let round = 0;
    const supportedRes = await withStubResponses({
      onGenerate: async () => {
        round += 1;
        if (round === 1) {
          return {
            response: {
              kind: 'events',
              events: makeFunctionCallTurnEvents({
                model: 'gpt-img-stream',
                callId: 'call_stream_edit',
                itemId: 'fc_stream_edit',
                name: 'image_generation',
                argumentsJson: JSON.stringify({ prompt: 'combine all three' }),
              }).map(e => ok(e)),
            },
          };
        }
        return {
          response: {
            kind: 'events',
            events: makeSimpleResponseEvents({ model: 'gpt-img-stream', text: 'Edited!' }).map(e => ok(e)),
          },
        };
      },
      onImageEdits: async ({ model, payload }, scope) => {
        capturedEditRequest = payload;
        sniffRecordsSnapshot = rangedGetCalls.map(r => ({ ...r }));

        // Verify ChatGPT JSON path preserves LazyText ropes without calling fileStore.get.
        chatgptJsonPayload = serializeOpenAIImagesEditsJsonPayload(payload, model.id);

        // Drive real multipart upstream pipeline (`serializeOpenAIImagesEditsRequest` -> `sendHttp` -> `encodeMultipartBody`).
        const mockPipelines = createMockHttpPipelines('mock-edit');
        const multipartResult = await runPipeline(
          mockPipelines.openaiImagesEdits!,
          {
            upstream: stubUpstreamSnapshot({ config: { baseUrl: 'https://mock-edit.test/v1' } }),
            model,
            payload,
            'inbound.http.headers': [],
          },
          stubUpstreamServices({
            fileStore: scope.services.fileStore,
            http: {
              fetcher: () => async (_url, init) => {
                expect(isReplayableBody(init.body)).toBe(true);
                if (!isReplayableBody(init.body)) throw new Error('expected ReplayableBody');
                const bodyBytes = await readReplayableBody(init.body);
                expect(bodyBytes.byteLength).toBe(init.body.contentLength);
                const contentType = new Headers(init.headers).get('content-type')!;
                const form = await new Response(bodyBytes, { headers: { 'content-type': contentType } }).formData();
                streamedFormFiles = await Promise.all(
                  form.getAll('image[]').map(async entry => {
                    const file = entry as File;
                    return {
                      name: file.name,
                      type: file.type,
                      bytes: new Uint8Array(await file.arrayBuffer()),
                    };
                  }),
                );
                return jsonResponse({
                  created: 1_700_000_000,
                  data: [{ b64_json: encodeBase64(new Uint8Array([1, 2, 3])) }],
                });
              },
            },
          }),
        );
        return multipartResult.response;
      },
    }, async () => await invokeHttpEntry(getCompiledHttpRoute('openaiResponses'), makeEnv(), {
      body: {
        model: 'gpt-img-stream',
        stream: false,
        store: false,
        previous_response_id: 'resp_lazy_supported',
        tools: [{ type: 'image_generation', model: 'gpt-image-2', action: 'edit' }],
        input: 'Combine them',
      },
    }));

    expect(supportedRes.response.status, supportedRes.bodyText).toBe(200);
    const supportedParsed = JSON.parse(supportedRes.bodyText) as {
      output: Array<{ type: string; status?: string; action?: string; result?: string | null }>;
    };
    expect(supportedParsed.output.find(i => i.type === 'image_generation_call')).toMatchObject({
      status: 'completed',
      action: 'edit',
      result: encodeBase64(new Uint8Array([1, 2, 3])),
    });
    // The single full read is `ig_hist_jpeg`'s spilled `revised_prompt`.
    expect(fullGetKeys).toHaveLength(1);
    expect(transcodeSpy).toHaveBeenCalledTimes(0);

    // Duplicate `msg_png` collapses to 3 unique blob sniffs (PNG, JPEG, WEBP).
    expect(sniffRecordsSnapshot).toHaveLength(3);
    for (const sniff of sniffRecordsSnapshot) {
      expect(sniff.offset).toBe(0);
      expect(sniff.length).toBe(12);
    }

    // All 4 upload sources in the OpenAIImagesEditsRequest stayed lazy with sniffed MIME types.
    expect(capturedEditRequest?.images).toHaveLength(4);
    const uploadFiles = capturedEditRequest!.images.map(source => {
      expect(source.type).toBe('upload');
      if (source.type !== 'upload') throw new Error('expected upload');
      expect(isLazyUploadedFile(source.file)).toBe(true);
      return source.file;
    });
    expect(uploadFiles.map(f => [f.name, f.mediaType])).toEqual([
      ['image_0.png', 'image/png'],
      ['image_1.png', 'image/png'],
      ['image_2.jpg', 'image/jpeg'],
      ['image_3.webp', 'image/webp'],
    ]);

    // Real multipart upload streamed exact raw bytes for all 4 images with 0 `fileStore.get` calls.
    expect(streamedFormFiles).toHaveLength(4);
    expect(streamedFormFiles[0]!.bytes).toEqual(pngBytes);
    expect(streamedFormFiles[1]!.bytes).toEqual(pngBytes);
    expect(streamedFormFiles[2]!.bytes).toEqual(jpegBytes);
    expect(streamedFormFiles[3]!.bytes).toEqual(webpBytes);

    // ChatGPT JSON edits preserved LazyText ropes directly without unspilling.
    const chatgptImages = (chatgptJsonPayload!.images as Array<{ image_url: unknown }>);
    expect(chatgptImages).toHaveLength(4);
    for (const [idx, expectedPrefix] of [
      'data:image/png;base64,',
      'data:image/png;base64,',
      'data:image/jpeg;base64,',
      'data:image/webp;base64,',
    ].entries()) {
      expect(isLazyText(chatgptImages[idx]!.image_url)).toBe(true);
      expect((chatgptImages[idx]!.image_url as LazyText).chunks[0]).toEqual({
        kind: 'inline',
        text: expectedPrefix,
      });
    }

    // 2. Spilled unsupported GIF source: header sniff detects GIF, unspills & transcodes ONCE
    // for duplicate references, and uploads eager image/webp bytes.
    fullGetKeys.length = 0;
    rangedGetCalls.length = 0;
    transcodeSpy.mockClear();
    let gifEditRequest: OpenAIImagesEditsRequest | undefined;
    let gifRound = 0;
    const gifRes = await withStubResponses({
      onGenerate: async () => {
        gifRound += 1;
        if (gifRound === 1) {
          return {
            response: {
              kind: 'events',
              events: makeFunctionCallTurnEvents({
                model: 'gpt-img-stream',
                callId: 'call_gif_edit',
                itemId: 'fc_gif_edit',
                name: 'image_generation',
                argumentsJson: JSON.stringify({ prompt: 'recolor gif' }),
              }).map(e => ok(e)),
            },
          };
        }
        return {
          response: {
            kind: 'events',
            events: makeSimpleResponseEvents({ model: 'gpt-img-stream', text: 'Transcoded!' }).map(e => ok(e)),
          },
        };
      },
      onImageEdits: async ({ payload }) => {
        gifEditRequest = payload;
        return {
          response: operationOk({ status: 200, headers: [['content-type', 'application/json']] }, {
            created: 1_700_000_000,
            data: [{ b64_json: encodeBase64(new Uint8Array([4, 5, 6])) }],
          }),
        };
      },
    }, async () => await invokeHttpEntry(getCompiledHttpRoute('openaiResponses'), makeEnv(), {
      body: {
        model: 'gpt-img-stream',
        stream: false,
        store: false,
        previous_response_id: 'resp_lazy_gif',
        tools: [{ type: 'image_generation', model: 'gpt-image-2', action: 'edit' }],
        input: 'Recolor the gifs',
      },
    }));

    expect(gifRes.response.status, gifRes.bodyText).toBe(200);
    expect(rangedGetCalls).toHaveLength(1);
    expect(rangedGetCalls[0]).toMatchObject({ offset: 0, length: 12 });
    expect(fullGetKeys).toHaveLength(1);
    expect(transcodeSpy).toHaveBeenCalledTimes(1);
    expect(transcodeSpy.mock.calls[0]![0]).toEqual(gifBytes);
    expect(gifEditRequest?.images).toHaveLength(2);
    for (const source of gifEditRequest!.images) {
      expect(source.type).toBe('upload');
      if (source.type === 'upload') {
        expect(isLazyUploadedFile(source.file)).toBe(false);
        expect(source.file.mediaType).toBe('image/webp');
      }
    }

    // 3. Mislabeled MIME (`data:image/png;base64,<GIF bytes>`), lazy `input_image_mask` (stays lazy
    // with 0 get calls + invalid lazy mask returns 400), and line-wrapped utf8-spilled input_image fallback.
    const mislabeledGifMsg = {
      type: 'message',
      id: 'msg_mislabeled_gif',
      role: 'user',
      content: [{ type: 'input_image', image_url: `data:image/png;base64,${encodeBase64(gifBytes)}` }],
    };
    const wrappedPngB64 = encodeBase64(pngBytes).replace(/(.{76})/g, '$1\n');
    const utf8WrappedPngMsg = {
      type: 'message',
      id: 'msg_utf8_wrapped_png',
      role: 'user',
      content: [{ type: 'input_image', image_url: `data:image/png;base64,${wrappedPngB64}` }],
    };
    const lazyMaskToolsItem = {
      type: 'additional_tools',
      id: 'add_lazy_mask',
      tools: [{
        type: 'image_generation',
        model: 'gpt-image-2',
        action: 'edit',
        input_image_mask: { image_url: `data:image/png;base64,${encodeBase64(pngBytes)}` },
      }],
    };
    const invalidLazyMaskToolsItem = {
      type: 'additional_tools',
      id: 'add_invalid_lazy_mask',
      tools: [{
        type: 'image_generation',
        model: 'gpt-image-2',
        action: 'edit',
        input_image_mask: { image_url: `data:image/png,${'not-base64-'.repeat(4_000)}` },
      }],
    };
    await repo.openaiResponsesItems.insertMany([
      { id: 'msg_mislabeled_gif', apiKeyId: apiKey.id, payload: { item: mislabeledGifMsg }, itemHash: contentHasher.hashValue(mislabeledGifMsg), refreshedAt },
      { id: 'msg_utf8_wrapped_png', apiKeyId: apiKey.id, payload: { item: utf8WrappedPngMsg }, itemHash: contentHasher.hashValue(utf8WrappedPngMsg), refreshedAt },
      { id: 'add_lazy_mask', apiKeyId: apiKey.id, payload: { item: lazyMaskToolsItem }, itemHash: contentHasher.hashValue(lazyMaskToolsItem), refreshedAt },
      { id: 'add_invalid_lazy_mask', apiKeyId: apiKey.id, payload: { item: invalidLazyMaskToolsItem }, itemHash: contentHasher.hashValue(invalidLazyMaskToolsItem), refreshedAt },
    ], 0);
    await repo.openaiResponsesSnapshots.insert({
      id: 'resp_lazy_mask_only',
      apiKeyId: apiKey.id,
      itemIds: ['add_lazy_mask'],
      refreshedAt,
    });
    await repo.openaiResponsesSnapshots.insert({
      id: 'resp_invalid_lazy_mask',
      apiKeyId: apiKey.id,
      itemIds: ['add_invalid_lazy_mask'],
      refreshedAt,
    });
    await repo.openaiResponsesSnapshots.insert({
      id: 'resp_mislabeled_and_utf8',
      apiKeyId: apiKey.id,
      itemIds: ['msg_mislabeled_gif', 'msg_utf8_wrapped_png'],
      refreshedAt,
    });

    // 3a. Spilled lazy input_image_mask stays lazy with 0 full fileStore.get calls and 1 ranged header sniff.
    fullGetKeys.length = 0;
    rangedGetCalls.length = 0;
    transcodeSpy.mockClear();
    let maskEditRequest: OpenAIImagesEditsRequest | undefined;
    let maskRound = 0;
    const maskRes = await withStubResponses({
      onGenerate: async () => {
        maskRound += 1;
        if (maskRound === 1) {
          return {
            response: {
              kind: 'events',
              events: makeFunctionCallTurnEvents({
                model: 'gpt-img-stream',
                callId: 'call_mask_edit',
                itemId: 'fc_mask_edit',
                name: 'image_generation',
                argumentsJson: JSON.stringify({ prompt: 'apply lazy mask' }),
              }).map(e => ok(e)),
            },
          };
        }
        return {
          response: {
            kind: 'events',
            events: makeSimpleResponseEvents({ model: 'gpt-img-stream', text: 'Masked!' }).map(e => ok(e)),
          },
        };
      },
      onImageEdits: async ({ payload }) => {
        maskEditRequest = payload;
        return {
          response: operationOk({ status: 200, headers: [['content-type', 'application/json']] }, {
            created: 1_700_000_000,
            data: [{ b64_json: encodeBase64(new Uint8Array([7, 8, 9])) }],
          }),
        };
      },
    }, async () => await invokeHttpEntry(getCompiledHttpRoute('openaiResponses'), makeEnv(), {
      body: {
        model: 'gpt-img-stream',
        stream: false,
        store: false,
        previous_response_id: 'resp_lazy_mask_only',
        input: 'Edit with lazy mask',
      },
    }));
    expect(maskRes.response.status, maskRes.bodyText).toBe(200);
    expect(fullGetKeys).toHaveLength(0);
    expect(rangedGetCalls).toHaveLength(1);
    expect(rangedGetCalls[0]).toMatchObject({ offset: 0, length: 12 });
    expect(maskEditRequest?.mask?.type).toBe('upload');
    if (maskEditRequest?.mask?.type === 'upload') {
      expect(isLazyUploadedFile(maskEditRequest.mask.file)).toBe(true);
      expect(maskEditRequest.mask.file.mediaType).toBe('image/png');
    }

    // 3b. Invalid spilled lazy input_image_mask returns 400 invalid_value.
    const badMaskRes = await withStubResponses({}, async () =>
      await invokeHttpEntry(getCompiledHttpRoute('openaiResponses'), makeEnv(), {
        body: {
          model: 'gpt-img-stream',
          stream: false,
          store: false,
          previous_response_id: 'resp_invalid_lazy_mask',
          input: 'Invalid lazy mask',
        },
      }));
    expect(badMaskRes.response.status, badMaskRes.bodyText).toBe(400);
    expect(JSON.parse(badMaskRes.bodyText)).toMatchObject({
      error: {
        type: 'invalid_request_error',
        code: 'invalid_value',
        message: 'image_generation input_image_mask.image_url must contain valid base64 image data.',
      },
    });

    // 3c. Mislabeled `data:image/png;base64,<GIF>` overrides MIME via header sniff and transcodes to WebP;
    // line-wrapped utf8-spilled PNG takes unspill fallback and uploads as eager PNG.
    fullGetKeys.length = 0;
    rangedGetCalls.length = 0;
    transcodeSpy.mockClear();
    let mixedEditRequest: OpenAIImagesEditsRequest | undefined;
    let mixedRound = 0;
    const mixedRes = await withStubResponses({
      onGenerate: async () => {
        mixedRound += 1;
        if (mixedRound === 1) {
          return {
            response: {
              kind: 'events',
              events: makeFunctionCallTurnEvents({
                model: 'gpt-img-stream',
                callId: 'call_mixed_edit',
                itemId: 'fc_mixed_edit',
                name: 'image_generation',
                argumentsJson: JSON.stringify({ prompt: 'mix mislabeled gif and wrapped png' }),
              }).map(e => ok(e)),
            },
          };
        }
        return {
          response: {
            kind: 'events',
            events: makeSimpleResponseEvents({ model: 'gpt-img-stream', text: 'Mixed!' }).map(e => ok(e)),
          },
        };
      },
      onImageEdits: async ({ payload }) => {
        mixedEditRequest = payload;
        return {
          response: operationOk({ status: 200, headers: [['content-type', 'application/json']] }, {
            created: 1_700_000_000,
            data: [{ b64_json: encodeBase64(new Uint8Array([10, 11])) }],
          }),
        };
      },
    }, async () => await invokeHttpEntry(getCompiledHttpRoute('openaiResponses'), makeEnv(), {
      body: {
        model: 'gpt-img-stream',
        stream: false,
        store: false,
        previous_response_id: 'resp_mislabeled_and_utf8',
        tools: [{ type: 'image_generation', model: 'gpt-image-2', action: 'edit' }],
        input: 'Edit both',
      },
    }));
    expect(mixedRes.response.status, mixedRes.bodyText).toBe(200);
    // 1 full get for utf8-spilled line-wrapped PNG during registration + 1 full get for mislabeled GIF transcode.
    expect(fullGetKeys).toHaveLength(2);
    expect(rangedGetCalls).toHaveLength(1);
    expect(rangedGetCalls[0]).toMatchObject({ offset: 0, length: 12 });
    expect(transcodeSpy).toHaveBeenCalledTimes(1);
    expect(transcodeSpy.mock.calls[0]![0]).toEqual(gifBytes);
    expect(mixedEditRequest?.images).toHaveLength(2);
    const [firstMixed, secondMixed] = mixedEditRequest!.images;
    expect(firstMixed?.type).toBe('upload');
    if (firstMixed?.type === 'upload') {
      expect(isLazyUploadedFile(firstMixed.file)).toBe(false);
      expect(firstMixed.file.mediaType).toBe('image/webp');
    }
    expect(secondMixed?.type).toBe('upload');
    if (secondMixed?.type === 'upload' && !isLazyUploadedFile(secondMixed.file)) {
      expect(secondMixed.file.mediaType).toBe('image/png');
      expect(secondMixed.file.bytes).toEqual(pngBytes);
    } else {
      throw new Error('expected eager unspilled PNG from utf8-spilled line-wrapped base64');
    }
  });

  it('preserves batch order across mixed ordinary, same-batch hosted, deferred client/namespaced calls, replay carriers, and unclosed shim failures', async () => {
    const { env, model } = await searchEnv();
    const searchedQueries: string[] = [];
    const observedTurns: CanonicalOpenAIResponsesPayload<TextValue>[] = [];

    const mixedBatchRes = await withStubResponses({
      onGenerate: async ({ payload }) => {
        observedTurns.push(payload);
        const output: OpenAIResponsesOutputItemEx[] = [
          { type: 'function_call', id: 'fc_pre', call_id: 'call_pre', name: 'pre_fn', arguments: '{"step":0}', status: 'completed' },
          { type: 'function_call', id: 'fc_ws1', call_id: 'call_ws1', name: 'web_search', arguments: JSON.stringify({ search_query: [{ q: 'alpha' }] }), status: 'completed' },
          { type: 'function_call', id: 'fc_ns', call_id: 'call_ns', name: 'web_search', namespace: 'client_ns', arguments: '{"ns":true}', status: 'completed' },
          { type: 'function_call', id: 'fc_ws2', call_id: 'call_ws2', name: 'web_search', arguments: JSON.stringify({ search_query: [{ q: 'beta' }] }), status: 'completed' },
          { type: 'custom_tool_call', id: 'ct_post', call_id: 'call_ct', name: 'custom_after', input: 'payload', status: 'completed' },
          { type: 'message', id: 'msg_inline', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Working...', annotations: [] }] },
        ];
        const events = openaiResponsesResultToEvents({
          object: 'response', id: 'resp_batch_1', status: 'completed', model, output,
          error: null, incomplete_details: null, usage: { input_tokens: 12, output_tokens: 8, total_tokens: 20 },
        });
        return { response: { kind: 'events', events: events.map(frame => ok(frame.event)) } };
      },
    }, async () => await withMockedTavily(q => { searchedQueries.push(q); }, async () =>
      await invokeHttpEntry(getCompiledHttpRoute('openaiResponses'), env, {
        body: {
          model,
          stream: false,
          input: 'Run mixed batch',
          tools: [
            { type: 'web_search' },
            { type: 'function', name: 'pre_fn', parameters: { type: 'object', properties: {} } },
            { type: 'custom', name: 'custom_after' },
          ],
        },
      })));

    expect(mixedBatchRes.response.status, mixedBatchRes.bodyText).toBe(200);
    expect(searchedQueries).toEqual(['alpha', 'beta']);
    expect(observedTurns).toHaveLength(1);
    const batchParsed = JSON.parse(mixedBatchRes.bodyText) as OpenAIResponsesResultEx;
    expect(batchParsed.output.map(item => `${item.type}:${'name' in item ? ('namespace' in item && item.namespace ? `${item.namespace}.${item.name}` : item.name) : item.id?.slice(0, 3) ?? ''}`)).toEqual([
      'reasoning:rs_',
      'function_call:pre_fn',
      'message:msg',
      'reasoning:rs_',
      'web_search_call:ws_',
      'function_call:client_ns.web_search',
      'reasoning:rs_',
      'web_search_call:ws_',
      'custom_tool_call:custom_after',
    ]);

    const replayTurns: CanonicalOpenAIResponsesPayload<TextValue>[] = [];
    const replayRes = await withStubResponses({
      onGenerate: async ({ payload }) => {
        replayTurns.push(payload);
        return { response: { kind: 'events', events: makeSimpleResponseEvents({ model, text: 'Done' }).map(e => ok(e)) } };
      },
    }, async () => await invokeHttpEntry(getCompiledHttpRoute('openaiResponses'), env, {
      body: {
        model,
        stream: false,
        tools: [{ type: 'web_search' }],
        input: [
          ...batchParsed.output,
          { type: 'function_call_output', call_id: 'call_pre', output: 'ok_pre' },
          { type: 'function_call_output', call_id: 'call_ns', output: 'ok_ns' },
          { type: 'custom_tool_call_output', call_id: 'call_ct', output: 'ok_ct' },
        ],
      },
    }));
    expect(replayRes.response.status, replayRes.bodyText).toBe(200);
    const replayedFunctionCalls = replayTurns[0]!.input.filter(item => item.type === 'function_call');
    expect(replayedFunctionCalls.map(fc => fc.call_id)).toEqual(['call_pre', 'call_ws1', 'call_ns', 'call_ws2']);
    const replayedOutputs = replayTurns[0]!.input.filter(item => item.type === 'function_call_output');
    expect(replayedOutputs.map(out => out.call_id)).toEqual(['call_ws1', 'call_ws2', 'call_pre', 'call_ns']);

    const unclosedRes = await withStubResponses({
      onGenerate: async () => ({
        response: {
          kind: 'events',
          events: [
            ok({ type: 'response.created', sequence_number: 0, response: { id: 'resp_u', object: 'response', created_at: 1, status: 'in_progress', model, output: [], error: null, incomplete_details: null } as OpenAIResponsesResultEx }),
            ok({ type: 'response.output_item.added', sequence_number: 1, output_index: 2, item: { type: 'function_call', id: 'fc_open', call_id: 'call_open', name: 'web_search', arguments: '', status: 'in_progress' } }),
            ok({ type: 'response.completed', sequence_number: 2, response: { id: 'resp_u', object: 'response', created_at: 1, status: 'completed', model, output: [], error: null, incomplete_details: null } as OpenAIResponsesResultEx }),
          ],
        },
      }),
    }, async () => await invokeHttpEntry(getCompiledHttpRoute('openaiResponses'), env, {
      body: { model, stream: true, input: 'Unclosed', tools: [{ type: 'web_search' }] },
    }));
    const unclosedFrames = parseSseEvents(unclosedRes.bodyText);
    const failedFrame = unclosedFrames.find(frame => frame.event === 'response.failed');
    expect(failedFrame).toBeDefined();
    expect(JSON.parse(failedFrame!.data)).toMatchObject({
      response: {
        status: 'failed',
        error: { code: 'server_error', message: expect.stringContaining('without closing shim call items at upstream output_index 2') },
      },
    });
  });
});
