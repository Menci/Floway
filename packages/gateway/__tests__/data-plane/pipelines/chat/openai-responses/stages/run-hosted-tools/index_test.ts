import { describe, expect, it } from 'vitest';

import { createOpenAIImagesGenerationsSubRequestEntry } from '../../../../../../../src/data-plane/pipelines/image/openai-images/index.ts';
import type { WebSearchConfig } from '../../../../../../../src/data-plane/tools/web-search/types.ts';
import { createTestPipelineEnv } from '../../../../common/test-fixtures.ts';
import {
  buildTestResponsesEntries,
  createStubResponsesPlugin,
  createStubSubRequests,
  invokeHttpEntry,
  makeSimpleResponseEvents,
  parseSseEvents,
  seedUpstreamModel,
} from '../../fixtures.ts';
import { carryResources, compose, createStream, defineTerminal, err, ok, optional, required, type Result } from '@floway-dev/pipeline';
import { sseFrame } from '@floway-dev/protocols/common';
import type { OpenAIImagesGenerationsPayload, OpenAIImagesStreamItem } from '@floway-dev/protocols/openai-images';
import type {
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesOutputItemEx,
  OpenAIResponsesResultEx,
  OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import { jsonResponse, withMockedFetch } from '@floway-dev/test-utils';
import {
  inboundHttpHeadersSpace,
  OPTIONAL_FLAG_IDS,
  protocolOpSpaces,
  UPSTREAM_PIPELINE_RESPONSE,
  UPSTREAM_REQUEST,
  upstreamBaseSpace,
  type FlagDefaults,
  type UpstreamPipelineResponse,
  type UpstreamPlugin,
  type UpstreamStreamError,
} from '@floway-dev/upstream';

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
  it('runs local web_search via services.localWebSearch outside scope.run, folds round 2 via producer.next, and enforces max_tool_calls exhaustion', async () => {
    const env = createTestPipelineEnv();
    await env.repo.webSearchConfig.save(makeWebSearchConfig(false));
    await seedUpstreamModel(env.repo, {
      model: {
        id: 'gpt-search',
        enabledFlags: ['openai-responses-web-search-shim'],
      },
    });

    const localSearchQueries: string[] = [];
    const seenRounds: CanonicalOpenAIResponsesPayload[] = [];
    let alphaCalls = 0;

    const plugin = createStubResponsesPlugin({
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
    });

    const entries = buildTestResponsesEntries({
      plugins: [plugin],
      subRequests: createStubSubRequests({
        onAlphaSearch: async () => {
          alphaCalls += 1;
          return {
            'outbound.http.head': ok({ status: 200, headers: [['content-type', 'application/json']] }),
            response: ok({ kind: 'json', value: { output: '' } }),
          };
        },
      }),
    });

    const { response, bodyText } = await withMockedTavily(
      q => { localSearchQueries.push(q); },
      async () => await invokeHttpEntry(entries.generate, env, {
        body: {
          model: 'gpt-search',
          stream: true,
          max_tool_calls: 1,
          tools: [{ type: 'web_search' }],
          input: 'What is Floway architecture?',
        },
      }),
    );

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
        enabledFlags: ['openai-responses-web-search-shim'],
      },
    });

    const observedSubRequestDumps: unknown[] = [];
    let round = 0;
    const plugin = createStubResponsesPlugin({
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
    });

    const entries = buildTestResponsesEntries({
      plugins: [plugin],
      subRequests: createStubSubRequests({
        onAlphaSearch: async (_req, services) => {
          observedSubRequestDumps.push(services.dump);
          return {
            'outbound.http.head': ok({ status: 200, headers: [['content-type', 'application/json']] }),
            response: ok({ kind: 'json', value: { output: 'Alpha Hit: https://alpha.test' } }),
          };
        },
      }),
    });

    const { response, bodyText } = await invokeHttpEntry(entries.generate, env, {
      body: {
        model: 'gpt-alpha',
        stream: false,
        tools: [{ type: 'web_search' }],
        input: 'Search via alpha',
      },
    });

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
        enabledFlags: ['openai-responses-image-generation-shim'],
      },
    });

    const observedImageRequests: { readonly modelId: string; readonly prompt: string; readonly dump: unknown }[] = [];
    let round = 0;
    const plugin = createStubResponsesPlugin({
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
    });

    const entries = buildTestResponsesEntries({
      plugins: [plugin],
      subRequests: createStubSubRequests({
        onImageGenerations: async (req, services) => {
          observedImageRequests.push({
            modelId: req.modelId,
            prompt: req.payload.prompt,
            dump: services.dump,
          });
          return {
            'outbound.http.head': ok({ status: 200, headers: [['content-type', 'application/json']] }),
            response: ok({
              created: 1_700_000_000,
              data: [{ b64_json: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' }],
            }),
          };
        },
      }),
    });

    const { response, bodyText } = await invokeHttpEntry(entries.generate, env, {
      body: {
        model: 'gpt-img',
        stream: false,
        tools: [{ type: 'image_generation', model: 'gpt-image-1' }],
        input: 'Draw a lighthouse',
      },
    });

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
        enabledFlags: ['openai-responses-image-generation-shim'],
      },
      extraModels: [
        {
          id: 'gpt-image-stream',
          kind: 'image',
          endpoints: { openaiImagesGenerations: {} },
        },
      ],
    });

    const seenImagePayloads: OpenAIImagesGenerationsPayload[] = [];
    const imagePlugin: UpstreamPlugin = {
      kind: 'custom',
      defaultFlags: Object.fromEntries(OPTIONAL_FLAG_IDS.map(id => [id, false])) as FlagDefaults,
      pipelines: {
        openaiImagesGenerations: compose({
          name: 'test:image-stream-upstream',
          spaces: [upstreamBaseSpace, inboundHttpHeadersSpace, protocolOpSpaces.openaiImagesGenerations],
          request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
          response: UPSTREAM_PIPELINE_RESPONSE,
          stages: [
            defineTerminal({
              name: 'test:image-stream-upstream',
              request: {
                payload: required<OpenAIImagesGenerationsPayload>(),
              },
              response: {
                response: required<UpstreamPipelineResponse<'openaiImagesGenerations'>['response']>(),
                'outbound.http.head': required<UpstreamPipelineResponse<'openaiImagesGenerations'>['outbound.http.head']>(),
                'outbound.http.dialStartedAt': optional<number>(),
              },
              execute: async (req, scope) => {
                seenImagePayloads.push(req.payload);
                const stream = createStream<Result<OpenAIImagesStreamItem, UpstreamStreamError>>(scope, () => (async function* () {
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
                  'outbound.http.head': ok({ status: 200, headers: [['content-type', 'text/event-stream']] }),
                  response: carryResources(ok(stream), stream),
                };
              },
            }),
          ],
        }),
      },
      getModels: async () => [],
    };

    let round = 0;
    const responsesPlugin = createStubResponsesPlugin({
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
    });

    const entries = buildTestResponsesEntries({
      plugins: [responsesPlugin],
      subRequests: {
        ...createStubSubRequests(),
        imageGenerations: createOpenAIImagesGenerationsSubRequestEntry([imagePlugin]),
      },
    });

    const { response, bodyText, bg } = await invokeHttpEntry(entries.generate, env, {
      body: {
        model: 'gpt-img-partials',
        stream: true,
        tools: [{ type: 'image_generation', model: 'gpt-image-stream', partial_images: 2 }],
        input: 'Draw a glowing prism',
      },
    });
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
        enabledFlags: ['openai-responses-web-search-shim'],
      },
    });

    let round = 0;
    const plugin = createStubResponsesPlugin({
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
    });

    const entries = buildTestResponsesEntries({ plugins: [plugin] });

    const { response, bodyText } = await withMockedTavily(
      () => {},
      async () => await invokeHttpEntry(entries.generate, env, {
        body: {
          model: 'gpt-panic-r2',
          stream: true,
          tools: [{ type: 'web_search' }],
          input: 'Trigger panic on round 2',
        },
      }),
    );

    // Headers already flushed after round 1 emitted response.created; encode-http catches the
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
      useRealSubRequest: true,
      expectedCode: 'model_not_found' as string | null,
    },
    {
      label: 'local 400 unsupported image model -> model_not_supported',
      imageModel: 'edits-only-image-model',
      useRealSubRequest: true,
      expectedCode: 'model_not_supported' as string | null,
    },
    {
      label: 'upstream 400 without error code -> null',
      imageModel: 'gpt-image-err',
      useRealSubRequest: false,
      upstreamStatus: 400,
      expectedCode: null as string | null,
    },
    {
      label: 'upstream 503 without error code -> server_error',
      imageModel: 'gpt-image-err',
      useRealSubRequest: false,
      upstreamStatus: 503,
      expectedCode: 'server_error' as string | null,
    },
  ])('maps image_generation sub-request failures without synthesizing upstream_status ($label)', async scenario => {
    const env = createTestPipelineEnv();
    await seedUpstreamModel(env.repo, {
      model: {
        id: 'gpt-img-err-host',
        enabledFlags: ['openai-responses-image-generation-shim'],
      },
      extraModels: [
        {
          id: 'edits-only-image-model',
          kind: 'image',
          endpoints: { openaiImagesEdits: {} },
        },
      ],
    });

    let round = 0;
    const plugin = createStubResponsesPlugin({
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
    });

    const entries = buildTestResponsesEntries({
      plugins: [plugin],
      subRequests: scenario.useRealSubRequest
        ? {
            ...createStubSubRequests(),
            imageGenerations: createOpenAIImagesGenerationsSubRequestEntry([]),
          }
        : createStubSubRequests({
            onImageGenerations: async () => ({
              'outbound.http.head': ok({ status: scenario.upstreamStatus!, headers: [['content-type', 'text/plain']] }),
              response: err({ kind: 'raw', body: { kind: 'text', text: 'backend failed' } }),
            }),
          }),
    });

    const { response, bodyText } = await invokeHttpEntry(entries.generate, env, {
      body: {
        model: 'gpt-img-err-host',
        stream: false,
        tools: [{ type: 'image_generation', model: scenario.imageModel }],
        input: 'Generate an image',
      },
    });

    expect(response.status, bodyText).toBe(200);
    const parsed = JSON.parse(bodyText) as {
      output: { type: string; status?: string; error?: { code: string | null; message: string } }[];
    };
    const imageItem = parsed.output.find(item => item.type === 'image_generation_call');
    expect(imageItem).toBeDefined();
    expect(imageItem!.status).toBe('failed');
    expect(imageItem!.error?.code).toBe(scenario.expectedCode);
  });
});
