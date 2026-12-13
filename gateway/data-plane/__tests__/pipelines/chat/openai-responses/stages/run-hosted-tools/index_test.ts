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
import { hashOpenAIResponsesJson, quantizeOpenAIResponsesRefreshedAt, SqlRepo } from '@floway-dev/gateway-repo';
import { createSqliteTestDb } from '@floway-dev/gateway-repo/testing';
import { createLocalWebSearchService } from '@floway-dev/gateway-web-search';
import type { WebSearchConfig } from '@floway-dev/gateway-web-search';
import { createHostScope, createStream, err, ok, type Result } from '@floway-dev/pipeline';
import { encodeBase64, sseFrame, type TextValue } from '@floway-dev/protocols/common';
import type { OpenAIImagesGenerationsPayload, OpenAIImagesStreamItem } from '@floway-dev/protocols/openai-images';
import type {
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesOutputItemEx,
  OpenAIResponsesResultEx,
  OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import { jsonResponse, MemoryFileStore, withMockedFetch } from '@floway-dev/test-utils';
import {
  deriveUpstreamResponsesPrefixHashKey,
  operationOk,
  transportError,
  type OperationStreamError,
} from '@floway-dev/upstream';
import { stubUpstreamOptions } from '@floway-dev/upstream/testing';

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
          kind: 'image',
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
          kind: 'image',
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
          kind: 'image',
          endpoints: { openaiImagesEdits: {} },
        },
        {
          id: 'gpt-image-err',
          kind: 'image',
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
          kind: 'image',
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
          kind: 'image',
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

  it('deduplicates shared LazyText blobs across image_generation edit sources and loads LazyText revised_prompt', async () => {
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

    const polyKey = deriveUpstreamResponsesPrefixHashKey(
      Uint8Array.from({ length: 32 }, (_, i) => Number.parseInt(apiKey.serverSecret.slice(i * 2, i * 2 + 2), 16)),
    );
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
        itemHash: hashOpenAIResponsesJson(imgItem, polyKey),
        refreshedAt,
      },
      {
        id: 'ig_prior_lazy',
        apiKeyId: apiKey.id,
        payload: { item: priorCallItem },
        itemHash: hashOpenAIResponsesJson(priorCallItem, polyKey),
        refreshedAt,
      },
    ], 0, polyKey);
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
    // Duplicate references to `msg_lazy_img` collapse to 1 read (+ 1 read for `revised_prompt`).
    expect(getSpy).toHaveBeenCalledTimes(2);
    const synthesizedCall = forwardedWithTool!.input.find(item => item.type === 'function_call');
    expect(synthesizedCall?.type).toBe('function_call');
    if (synthesizedCall?.type === 'function_call') {
      expect(JSON.parse(synthesizedCall.arguments)).toEqual({ prompt: revisedPromptText });
    }

    // Replay-only turn (no hosted image_generation tool) still loads `revised_prompt` without reading input images.
    getSpy.mockClear();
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
    const replayCall = forwardedReplayOnly!.input.find(item => item.type === 'function_call');
    expect(replayCall?.type).toBe('function_call');
    if (replayCall?.type === 'function_call') {
      expect(JSON.parse(replayCall.arguments)).toEqual({ prompt: revisedPromptText });
    }
  });
});
