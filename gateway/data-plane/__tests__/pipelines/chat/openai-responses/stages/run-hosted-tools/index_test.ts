import { describe, expect, it, vi } from 'vitest';

import { createGatewayServices } from '../../../../../../src/pipelines/common/services.ts';
import { getCompiledDataPlane } from '../../../../../../src/pipelines/compiled.ts';
import { createTestPipelineEnv, makeTestApiKey } from '../../../../common/test-fixtures.ts';
import {
  invokeHttpEntry,
  makeSimpleResponseEvents,
  parseSseEvents,
  seedUpstreamModel,
  withStubResponses,
} from '../../fixtures.ts';
import { resolveClientSettings } from '@floway-dev/gateway-contracts';
import { createOpenAIResponsesContentHasher, quantizeOpenAIResponsesRefreshedAt, SqlRepo } from '@floway-dev/gateway-repo';
import { createSqliteTestDb } from '@floway-dev/gateway-repo/testing';
import { createLocalWebSearchService } from '@floway-dev/gateway-web-search';
import type { WebSearchConfig } from '@floway-dev/gateway-web-search';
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
  type OpenAIResponsesStreamEventEx,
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

const makeFunctionCallTurnEvents = (args: {
  readonly model: string;
  readonly callId: string;
  readonly itemId: string;
  readonly name: string;
  readonly argumentsJson: string;
  readonly usage?: OpenAIResponsesResultEx['usage'];
}): readonly OpenAIResponsesStreamEventEx[] => {
  const fnItem: OpenAIResponsesOutputItemEx = {
    type: 'function_call',
    id: args.itemId,
    call_id: args.callId,
    name: args.name,
    arguments: args.argumentsJson,
    status: 'completed',
  };
  const base: OpenAIResponsesResultEx = {
    id: 'resp_turn_1',
    object: 'response',
    model: args.model,
    status: 'in_progress',
    output: [],
    error: null,
    incomplete_details: null,
  };
  return [
    { type: 'response.created', sequence_number: 0, response: base },
    { type: 'response.in_progress', sequence_number: 1, response: base },
    {
      type: 'response.output_item.added',
      sequence_number: 2,
      output_index: 0,
      item: { ...fnItem, status: 'in_progress', arguments: '' },
    },
    {
      type: 'response.function_call_arguments.delta',
      sequence_number: 3,
      item_id: args.itemId,
      output_index: 0,
      delta: args.argumentsJson,
    },
    {
      type: 'response.function_call_arguments.done',
      sequence_number: 4,
      item_id: args.itemId,
      output_index: 0,
      arguments: args.argumentsJson,
    },
    {
      type: 'response.output_item.done',
      sequence_number: 5,
      output_index: 0,
      item: fnItem,
    },
    {
      type: 'response.completed',
      sequence_number: 6,
      response: {
        ...base,
        status: 'completed',
        output: [fnItem],
        usage: args.usage ?? { input_tokens: 15, output_tokens: 6, total_tokens: 21 },
      },
    },
  ];
};

const makeWebSearchConfig = (passthroughOpenAiSearch = false): WebSearchConfig => ({
  backend: 'tavily',
  tavily: { apiKey: 'tvly-test' },
  microsoftWebIq: { apiKey: '' },
  jina: { apiKey: '' },
  passthroughOpenAiSearch: {
    enabled: passthroughOpenAiSearch,
    upstreamId: passthroughOpenAiSearch ? 'up_test_1' : '',
    model: passthroughOpenAiSearch ? 'gpt-alpha' : '',
  },
});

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
          content: 'Floway clean-room pipeline runtime.',
        },
      ],
    });
  }
  throw new Error(`Unexpected fetch ${request.url}`);
}, run);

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
    const env = createTestPipelineEnv();
    await env.repo.webSearchConfig.save(makeWebSearchConfig(false));
    const model = 'gpt-search';
    await seedUpstreamModel(env.repo, {
      model: { id: model, options: stubUpstreamOptions({ openaiResponsesWebSearch: 'shim' }) },
    });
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
      await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, {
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
    const env = createTestPipelineEnv();
    await env.repo.webSearchConfig.save(makeWebSearchConfig(false));
    const model = 'gpt-search';
    await seedUpstreamModel(env.repo, {
      model: { id: model, options: stubUpstreamOptions({ openaiResponsesWebSearch: 'shim' }) },
    });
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
      await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, {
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

  it('runs local web_search via services.localWebSearch outside scope.run, folds round 2 via producer.next, and enforces max_tool_calls exhaustion', async () => {
    const env = createTestPipelineEnv();
    await env.repo.webSearchConfig.save(makeWebSearchConfig(false));
    await seedUpstreamModel(env.repo, {
      model: {
        id: 'gpt-search',
        options: stubUpstreamOptions({ openaiResponsesWebSearch: 'shim' }),
      },
    });

    const localSearchQueries: string[] = [];
    const seenRounds: CanonicalOpenAIResponsesPayload<TextValue>[] = [];
    let alphaCalls = 0;

    const { response, bodyText } = await withStubResponses({
      onGenerate: async ({ payload }) => {
        seenRounds.push(payload);
        if (seenRounds.length === 1) {
          return {
            response: {
              kind: 'events',
              events: makeFunctionCallTurnEvents({
                model: 'gpt-search',
                callId: 'call_ws_1',
                itemId: 'fc_ws_1',
                name: 'web_search',
                argumentsJson: JSON.stringify({ search_query: [{ q: 'floway architecture' }] }),
                usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
              }).map(e => ok(e)),
            },
          };
        }
        return {
          response: {
            kind: 'events',
            events: makeSimpleResponseEvents({
              model: 'gpt-search',
              text: 'Floway uses a clean-room pipeline.',
              usage: { input_tokens: 30, output_tokens: 12, total_tokens: 42 },
            }).map(e => ok(e)),
          },
        };
      },
      onAlphaSearch: async () => {
        alphaCalls += 1;
        return {
          response: operationOk({ status: 200, headers: [['content-type', 'application/json']] }, { kind: 'json', value: { output: '' } }),
        };
      },
    }, async () => await withMockedTavily(
      q => { localSearchQueries.push(q); },
      async () => await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, {
        body: {
          model: 'gpt-search',
          stream: true,
          max_tool_calls: 1,
          tools: [{ type: 'web_search' }],
          input: 'What is Floway architecture?',
        },
      }),
    ));

    expect(response.status, bodyText).toBe(200);
    expect(localSearchQueries).toEqual(['floway architecture']);
    expect(alphaCalls).toBe(0);
    expect(seenRounds).toHaveLength(2);
    // Round 2 exhausted max_tool_calls: omits max_tool_calls and sets tool_choice='none'.
    expect(seenRounds[1]!.max_tool_calls).toBeUndefined();
    expect(seenRounds[1]!.tool_choice).toBe('none');

    const frames = parseSseEvents(bodyText);
    expect(frames.some(f => f.event === 'response.web_search_call.completed')).toBe(true);
    const completedFrame = frames.find(f => f.event === 'response.completed');
    expect(completedFrame).toBeDefined();
    const completed = JSON.parse(completedFrame!.data) as {
      response: {
        output: { type: string }[];
        usage: { input_tokens: number; output_tokens: number };
      };
    };
    expect(completed.response.output.some(item => item.type === 'web_search_call')).toBe(true);
    expect(completed.response.output.some(item => item.type === 'message')).toBe(true);
    expect(completed.response.usage.input_tokens).toBe(40);
    expect(completed.response.usage.output_tokens).toBe(17);
  });

  it('dispatches web_search passthrough via producer.run(alphaSearch) with subRequestServices (dump === null)', async () => {
    const env = createTestPipelineEnv();
    await env.repo.webSearchConfig.save(makeWebSearchConfig(true));
    await seedUpstreamModel(env.repo, {
      model: {
        id: 'gpt-alpha',
        options: stubUpstreamOptions({ openaiResponsesWebSearch: 'shim' }),
      },
    });

    const observedSubRequestDumps: unknown[] = [];
    let round = 0;
    const { response, bodyText } = await withStubResponses({
      onGenerate: async () => {
        round += 1;
        if (round === 1) {
          return {
            response: {
              kind: 'events',
              events: makeFunctionCallTurnEvents({
                model: 'gpt-alpha',
                callId: 'call_alpha_1',
                itemId: 'fc_alpha_1',
                name: 'web_search',
                argumentsJson: JSON.stringify({ search_query: [{ q: 'alpha query' }] }),
              }).map(e => ok(e)),
            },
          };
        }
        return {
          response: {
            kind: 'events',
            events: makeSimpleResponseEvents({ model: 'gpt-alpha', text: 'Alpha answer' }).map(e => ok(e)),
          },
        };
      },
      onAlphaSearch: async (_req, scope) => {
        observedSubRequestDumps.push(scope.services.dump);
        return {
          response: operationOk({ status: 200, headers: [['content-type', 'application/json']] }, { kind: 'json', value: { output: 'Alpha Hit: https://alpha.test' } }),
        };
      },
    }, async () => await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, {
      body: {
        model: 'gpt-alpha',
        stream: false,
        tools: [{ type: 'web_search' }],
        input: 'Search via alpha',
      },
    }));

    expect(response.status, bodyText).toBe(200);
    expect(observedSubRequestDumps).toEqual([null]);
    const parsed = JSON.parse(bodyText) as { output: { type: string }[] };
    expect(parsed.output.some(i => i.type === 'web_search_call')).toBe(true);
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
    }, async () => await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, {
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
    }, async () => await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, {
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

  it('propagates a second-round producer.next child panic cleanly as a stream panic while cancelling the child call', async () => {
    const env = createTestPipelineEnv();
    await env.repo.webSearchConfig.save(makeWebSearchConfig(false));
    await seedUpstreamModel(env.repo, {
      model: {
        id: 'gpt-panic-r2',
        options: stubUpstreamOptions({ openaiResponsesWebSearch: 'shim' }),
      },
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
                model: 'gpt-panic-r2',
                callId: 'call_ws_panic',
                itemId: 'fc_ws_panic',
                name: 'web_search',
                argumentsJson: JSON.stringify({ search_query: [{ q: 'trigger round 2 crash' }] }),
              }).map(e => ok(e)),
            },
          };
        }
        throw new Error('round 2 upstream panic boom');
      },
    }, async () => await withMockedTavily(
      () => {},
      async () => await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, {
        body: {
          model: 'gpt-panic-r2',
          stream: true,
          tools: [{ type: 'web_search' }],
          input: 'Trigger panic on round 2',
        },
      }),
    ));

    // Headers already flushed after round 1 emitted response.created; encode-protocol-response catches the
    // propagated stream panic cleanly (no uncancelled child call error!) and emits error + response.failed + [DONE].
    expect(response.status).toBe(200);
    const frames = parseSseEvents(bodyText);
    const errFrame = frames.find(f => f.event === 'error');
    expect(errFrame).toBeDefined();
    expect(errFrame!.data).toContain('round 2 upstream panic boom');
    expect(errFrame!.data).not.toContain('uncancelled');
    expect(frames.some(f => f.event === 'response.failed')).toBe(true);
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
    }, async () => await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, {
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
    }, async () => await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, {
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
    }, async () => await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, {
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
      expectedDetail: 'OpenAI search upstream returned HTTP 500: alpha search backend 500',
    },
  ])('converges web_search alpha-search sub-request $label into a failed web_search_call and lets round 2 recover', async scenario => {
    const env = createTestPipelineEnv();
    await env.repo.webSearchConfig.save(makeWebSearchConfig(true));
    await seedUpstreamModel(env.repo, {
      model: {
        id: 'gpt-alpha',
        options: stubUpstreamOptions({ openaiResponsesWebSearch: 'shim' }),
      },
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
                model: 'gpt-alpha',
                callId: 'call_alpha_fail',
                itemId: 'fc_alpha_fail',
                name: 'web_search',
                argumentsJson: JSON.stringify({ search_query: [{ q: 'alpha fail query' }] }),
              }).map(e => ok(e)),
            },
          };
        }
        return {
          response: {
            kind: 'events',
            events: makeSimpleResponseEvents({
              model: 'gpt-alpha',
              text: 'Web search failed; answering from existing knowledge.',
            }).map(e => ok(e)),
          },
        };
      },
      onAlphaSearch: async () => ({
        response: scenario.failAlpha(),
      }),
    }, async () => await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, {
      body: {
        model: 'gpt-alpha',
        stream: true,
        tools: [{ type: 'web_search' }],
        input: 'Search via alpha with failure',
      },
    }));

    expect(response.status, bodyText).toBe(200);
    expect(seenRounds).toHaveLength(2);
    const fnOutput = seenRounds[1]!.input.find(
      item => item.type === 'function_call_output' && item.call_id === 'call_alpha_fail',
    );
    expect(fnOutput).toBeDefined();
    expect(fnOutput!.type === 'function_call_output' ? fnOutput!.output : '').toBe(
      `Error: web_search failed: ${scenario.expectedDetail}`,
    );

    const frames = parseSseEvents(bodyText);
    expect(frames.some(f => f.event === 'response.web_search_call.completed')).toBe(true);
    const completedFrame = frames.find(f => f.event === 'response.completed');
    expect(completedFrame).toBeDefined();
    const completed = JSON.parse(completedFrame!.data) as {
      response: {
        output: { type: string; status?: string; action?: unknown }[];
      };
    };
    expect(completed.response.output.find(item => item.type === 'web_search_call')).toMatchObject({
      status: 'failed',
      action: { type: 'search', query: 'alpha fail query', queries: ['alpha fail query'] },
    });
    expect(completed.response.output.some(item => item.type === 'message')).toBe(true);
  });

  it('converges local web_search backend throw into a failed web_search_call and lets round 2 recover', async () => {
    const env = createTestPipelineEnv();
    await env.repo.webSearchConfig.save(makeWebSearchConfig(false));
    await seedUpstreamModel(env.repo, {
      model: {
        id: 'gpt-local-ws-throw',
        options: stubUpstreamOptions({ openaiResponsesWebSearch: 'shim' }),
      },
    });

    const baseLocalWebSearch = createLocalWebSearchService({ repo: env.bindings.repo });
    const failingServices = createGatewayServices({
      auth: env.services.auth,
      startedAt: env.services.startedAt,
      runtimeLocation: env.services.runtimeLocation,
      bindings: env.bindings,
      dump: null,
      clientSignal: env.services.clientSignal,
      localWebSearch: {
        ...baseLocalWebSearch,
        createSession: opts => ({
          ...baseLocalWebSearch.createSession(opts),
          getBackend: async () => {
            throw new Error('local web search backend crashed');
          },
        }),
      },
    });

    const seenRounds: CanonicalOpenAIResponsesPayload<TextValue>[] = [];
    const bg: Promise<unknown>[] = [];
    const host = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bg.push(p); },
    });

    try {
      const httpRes = await withStubResponses({
        onGenerate: async ({ payload }) => {
          seenRounds.push(payload);
          if (seenRounds.length === 1) {
            return {
              response: {
                kind: 'events',
                events: makeFunctionCallTurnEvents({
                  model: 'gpt-local-ws-throw',
                  callId: 'call_ws_local_throw',
                  itemId: 'fc_ws_local_throw',
                  name: 'web_search',
                  argumentsJson: JSON.stringify({ search_query: [{ q: 'local crash query' }] }),
                }).map(e => ok(e)),
              },
            };
          }
          return {
            response: {
              kind: 'events',
              events: makeSimpleResponseEvents({
                model: 'gpt-local-ws-throw',
                text: 'Local search backend failed; recovering gracefully.',
              }).map(e => ok(e)),
            },
          };
        },
      }, async () => {
        const call = host.run(getCompiledDataPlane().httpRoutes.openaiResponses.entry, {
          'inbound.http.url': 'https://gateway.test/v1/responses',
          'inbound.http.method': 'POST',
          'inbound.http.headers': [['content-type', 'application/json']],
          'inbound.http.body': {
            kind: 'json',
            value: {
              model: 'gpt-local-ws-throw',
              stream: false,
              tools: [{ type: 'web_search' }],
              input: 'Run local search with backend crash',
            },
          },
        }, failingServices);
        try {
          return await call;
        } finally {
          host.cancel(call);
        }
      });
      await Promise.all(bg);

      const { head, body } = httpRes['inbound.http.response'];
      expect(head.status).toBe(200);
      expect(body.kind).toBe('json');
      const parsed = (body.kind === 'json' ? body.value : {}) as {
        output: { type: string; status?: string; action?: unknown }[];
      };

      expect(seenRounds).toHaveLength(2);
      const fnOutput = seenRounds[1]!.input.find(
        item => item.type === 'function_call_output' && item.call_id === 'call_ws_local_throw',
      );
      expect(fnOutput).toBeDefined();
      expect(fnOutput!.type === 'function_call_output' ? fnOutput!.output : '').toBe(
        'Error: web_search failed: local web search backend crashed',
      );

      expect(parsed.output.find(item => item.type === 'web_search_call')).toMatchObject({
        status: 'failed',
        action: { type: 'search', query: 'local crash query', queries: ['local crash query'] },
      });
      expect(parsed.output.some(item => item.type === 'message')).toBe(true);
    } finally {
      host.close();
    }
  });

  it('propagates a second-round producer.next transport failure as a stream panic without swallowing it', async () => {
    const env = createTestPipelineEnv();
    await env.repo.webSearchConfig.save(makeWebSearchConfig(false));
    await seedUpstreamModel(env.repo, {
      model: {
        id: 'gpt-transport-r2',
        options: stubUpstreamOptions({ openaiResponsesWebSearch: 'shim' }),
      },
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
                model: 'gpt-transport-r2',
                callId: 'call_ws_r2_transport',
                itemId: 'fc_ws_r2_transport',
                name: 'web_search',
                argumentsJson: JSON.stringify({ search_query: [{ q: 'trigger round 2 transport failure' }] }),
              }).map(e => ok(e)),
            },
          };
        }
        return {
          response: {
            kind: 'error',
            error: transportError(new Error('round 2 upstream transport reset')).error,
          },
        };
      },
    }, async () => await withMockedTavily(
      () => {},
      async () => await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, {
        body: {
          model: 'gpt-transport-r2',
          stream: true,
          tools: [{ type: 'web_search' }],
          input: 'Trigger transport failure on round 2',
        },
      }),
    ));

    expect(response.status).toBe(200);
    const frames = parseSseEvents(bodyText);
    const errFrame = frames.find(f => f.event === 'error');
    expect(errFrame).toBeDefined();
    expect(errFrame!.data).toContain('round 2 upstream transport reset');
    expect(errFrame!.data).not.toContain('uncancelled');
    expect(frames.some(f => f.event === 'response.failed')).toBe(true);
    expect(frames.some(f => f.event === 'response.completed')).toBe(false);
    expect(frames.at(-1)?.data).toBe('[DONE]');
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
    }, async () => await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, makeEnv(), {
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
    }, async () => await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, makeEnv(), {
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

    // Track every 4 KiB chunk pull and cancellation on getStream() to prove header sniffing
    // reads only the minimal prefix chunk and cancels immediately.
    interface StreamReadRecord {
      readonly key: string;
      chunksPulled: number;
      cancelled: boolean;
    }
    const streamReads: StreamReadRecord[] = [];
    const baseGet = files.get.bind(files);
    const getSpy = vi.fn(async (key: string) => await baseGet(key));
    const getStreamSpy = vi.fn(async (key: string): Promise<ReadableStream<Uint8Array> | null> => {
      const full = await baseGet(key);
      if (full === null) return null;
      const record: StreamReadRecord = { key, chunksPulled: 0, cancelled: false };
      streamReads.push(record);
      let offset = 0;
      const chunkSize = 4 * 1024;
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          if (offset >= full.byteLength) {
            controller.close();
            return;
          }
          record.chunksPulled += 1;
          const end = Math.min(full.byteLength, offset + chunkSize);
          controller.enqueue(full.subarray(offset, end));
          offset = end;
        },
        cancel() {
          record.cancelled = true;
        },
      }, { highWaterMark: 0 });
    });
    const trackedFiles = {
      put: files.put.bind(files),
      putStream: files.putStream.bind(files),
      deleteKeys: files.deleteKeys.bind(files),
      get: getSpy,
      getStream: getStreamSpy,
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

    // 1. Supported spilled PNG + JPEG + WEBP sources: 0 image `fileStore.get` calls,
    // prefix-only header sniff, streaming multipart upload, AND LazyText preservation for ChatGPT JSON.
    let capturedEditRequest: OpenAIImagesEditsRequest | undefined;
    let sniffRecordsSnapshot: StreamReadRecord[] = [];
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
        sniffRecordsSnapshot = streamReads.map(r => ({ ...r }));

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
    }, async () => await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, makeEnv(), {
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
    // Only 1 `fileStore.get` call in the entire request: `revised_prompt` (0 for PNG/JPEG/WEBP!).
    expect(getSpy).toHaveBeenCalledTimes(1);
    expect(transcodeSpy).toHaveBeenCalledTimes(0);

    // Header-prefix sniffing deduplicated the duplicate PNG (3 unique blobs: PNG, JPEG, WEBP)
    // and cancelled each stream after reading only 1 chunk (4 KiB out of 40 KiB).
    expect(sniffRecordsSnapshot).toHaveLength(3);
    for (const sniff of sniffRecordsSnapshot) {
      expect(sniff.chunksPulled).toBe(1);
      expect(sniff.cancelled).toBe(true);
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
    getSpy.mockClear();
    getStreamSpy.mockClear();
    streamReads.length = 0;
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
    }, async () => await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, makeEnv(), {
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
    // Duplicate GIF references collapsed to 1 prefix sniff + 1 full read + 1 transcode.
    expect(streamReads).toHaveLength(1);
    expect(streamReads[0]!.chunksPulled).toBe(1);
    expect(streamReads[0]!.cancelled).toBe(true);
    expect(getSpy).toHaveBeenCalledTimes(1);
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

    // 3a. Spilled lazy input_image_mask stays lazy with 0 fileStore.get calls and 1-chunk header sniff.
    getSpy.mockClear();
    streamReads.length = 0;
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
    }, async () => await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, makeEnv(), {
      body: {
        model: 'gpt-img-stream',
        stream: false,
        store: false,
        previous_response_id: 'resp_lazy_mask_only',
        input: 'Edit with lazy mask',
      },
    }));
    expect(maskRes.response.status, maskRes.bodyText).toBe(200);
    expect(getSpy).toHaveBeenCalledTimes(0);
    expect(streamReads).toHaveLength(1);
    expect(streamReads[0]!.chunksPulled).toBe(1);
    expect(streamReads[0]!.cancelled).toBe(true);
    expect(maskEditRequest?.mask?.type).toBe('upload');
    if (maskEditRequest?.mask?.type === 'upload') {
      expect(isLazyUploadedFile(maskEditRequest.mask.file)).toBe(true);
      expect(maskEditRequest.mask.file.mediaType).toBe('image/png');
    }

    // 3b. Invalid spilled lazy input_image_mask returns 400 invalid_value.
    const badMaskRes = await withStubResponses({}, async () =>
      await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, makeEnv(), {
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
    getSpy.mockClear();
    streamReads.length = 0;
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
    }, async () => await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, makeEnv(), {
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
    // 1 get for utf8-spilled line-wrapped PNG during registration + 1 get for mislabeled GIF transcode.
    expect(getSpy).toHaveBeenCalledTimes(2);
    expect(streamReads).toHaveLength(1);
    expect(streamReads[0]!.chunksPulled).toBe(1);
    expect(streamReads[0]!.cancelled).toBe(true);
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
});
