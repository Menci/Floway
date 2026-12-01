import { describe, expect, test } from 'vitest';

import {
  assembleResponsesPipelines,
  createMockAlphaSearchEntry,
  createMockImageEditsEntry,
  createMockImageGenerationsEntry,
  createResponsesTestServices,
  defaultSubRequestEntries,
  responsesEnvelope,
  responsesFunctionCallEvents,
  responsesTextEvents,
} from './helpers.ts';
import {
  chatBodyEntrySlots,
  chatBodyExitSlots,
  chatFactsFor,
} from '../../../../../src/data-plane/pipelines/chat/common/facts.ts';
import { openAIResponsesFailureEvents } from '../../../../../src/data-plane/pipelines/chat/openai-responses/lib/stream-error.ts';
import { applyOpenAIResponsesAliasRules } from '../../../../../src/data-plane/pipelines/chat/openai-responses/stages/apply-alias-rules.ts';
import { disableOpenAIResponsesReasoningOnForcedToolChoice } from '../../../../../src/data-plane/pipelines/chat/openai-responses/stages/disable-reasoning-on-forced-tool-choice.ts';
import { forceOpenAIResponsesStoreFalse } from '../../../../../src/data-plane/pipelines/chat/openai-responses/stages/force-store-false.ts';
import { createOpenAIResponsesHostedToolsStage } from '../../../../../src/data-plane/pipelines/chat/openai-responses/stages/hosted-tools.ts';
import { lowerOpenAIResponsesAgentMessage } from '../../../../../src/data-plane/pipelines/chat/openai-responses/stages/lower-agent-message.ts';
import { lowerOpenAIResponsesStandaloneToolOutput } from '../../../../../src/data-plane/pipelines/chat/openai-responses/stages/lower-standalone-tool-output.ts';
import { normalizeOpenAIResponsesAssistantInput } from '../../../../../src/data-plane/pipelines/chat/openai-responses/stages/normalize-assistant-input.ts';
import { normalizeOpenAIResponsesEmptyToolsToolChoice } from '../../../../../src/data-plane/pipelines/chat/openai-responses/stages/normalize-empty-tools-tool-choice.ts';
import { nullOpenAIResponsesUnresolvedFunctionCallNamespace } from '../../../../../src/data-plane/pipelines/chat/openai-responses/stages/null-unresolved-function-call-namespace.ts';
import { applyOpenAIResponsesRoleCompatibility } from '../../../../../src/data-plane/pipelines/chat/openai-responses/stages/rewrite-roles.ts';
import { stripOpenAIResponsesPromptCacheKey } from '../../../../../src/data-plane/pipelines/chat/openai-responses/stages/strip-prompt-cache-key.ts';
import type { UsageObservation } from '../../../../../src/data-plane/pipelines/common/facts.ts';
import type { ExternalImageFetcher } from '../../../../../src/data-plane/pipelines/common/lib/external-image-fetcher.ts';
import { DumpAccumulator } from '../../../../../src/dump/accumulator.ts';
import { initDumpBroker, initDumpStore } from '../../../../../src/dump/registry.ts';
import { recordSelectedDumpMetadata, tokenUsageFromObservation } from '../../../../../src/dump/selected-usage.ts';
import { DEFAULT_WEB_SEARCH_CONFIG } from '../../../../../src/tools/web-search/config.ts';
import { installDumpStubs } from '../../../../dump/test-fixtures.ts';
import { buildTestApiKey, createTestHost, httpHead } from '../../common/helpers.ts';
import {
  createMockLocalWebSearchEntry,
  createMockUpstreamPipeline,
  createMockUpstreamPlugin,
  jsonBytes,
  readBodyText,
  readStreamResults,
  seedChatModel,
  streamFromItems,
} from '../common/helpers.ts';
import { asEntry, optional } from '@floway-dev/pipeline';
import type { OpenAIImagesStreamItem } from '@floway-dev/protocols/openai-images';
import type {
  OpenAIResponsesResultEx,
  OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import { assertResponseCanary, createResponseCanary, stubUpstreamModelSnapshot, stubUpstreamSnapshot } from '@floway-dev/test-utils';
import type { ProtocolStreamError } from '@floway-dev/upstream';

// Minimal valid 1x1 PNG image bytes encoded as base64.
const PNG_1X1_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0fQAAAAASUVORK5CYII=';

describe('openaiResponses hosted-tools pipeline', () => {
  test('hosted local web-search ReAct loop uses isolated sub-request services and accumulates multi-round Dump v1 usage', async () => {
    let round = 0;
    let sawSubRequestDump: unknown = 'unset';
    const plugin = createMockUpstreamPlugin('custom', {
      openaiResponses: createMockUpstreamPipeline('openaiResponses', async ({ payload, scope }) => {
        round += 1;
        if (round === 1) {
          const events = responsesFunctionCallEvents(
            payload.model,
            {
              callId: 'call_ws_1',
              name: 'web_search',
              argumentsJson: JSON.stringify({ search_query: [{ q: 'floway pipeline v8' }] }),
            },
            {
              responseId: 'resp_ws_r1',
              usage: { input_tokens: 40, output_tokens: 15, total_tokens: 55 },
            },
          );
          return {
            http: httpHead(200),
            outcome: { kind: 'stream', stream: streamFromItems(scope, events.map(value => ({ ok: true as const, value }))) },
          };
        }
        const events = responsesTextEvents(payload.model, 'Found Floway pipeline v8 docs.', {
          id: 'resp_ws_r2',
          usage: { input_tokens: 80, output_tokens: 25, total_tokens: 105 },
        });
        return {
          http: httpHead(200),
          outcome: { kind: 'stream', stream: streamFromItems(scope, events.map(value => ({ ok: true as const, value }))) },
        };
      }),
    });

    const localWebSearch = createMockLocalWebSearchEntry(async (_request, subServices) => {
      sawSubRequestDump = subServices.dump;
      return {
        kind: 'operations',
        result: {
          action: { type: 'search', query: 'floway pipeline v8' },
          results: [{ type: 'text_result', url: 'https://example.test/v8', title: 'Floway v8', snippet: 'Structured pipeline' }],
          renderedText: 'Floway v8: Structured pipeline',
        },
      };
    });

    const { openaiResponsesHttp } = assembleResponsesPipelines({
      plugins: [plugin],
      subRequests: { localWebSearch },
    });

    const dumpStubs = installDumpStubs(initDumpStore, initDumpBroker);
    const dumpWrites: Promise<unknown>[] = [];
    const apiKey = buildTestApiKey({ id: 'key_hosted_ws', dumpRetentionSeconds: 3600 });
    const dump = new DumpAccumulator(
      apiKey,
      { method: 'POST', path: '/v1/responses', headers: [], bodyByteLength: 0, streamError: null },
      new Uint8Array(),
      Date.now(),
      work => { dumpWrites.push(work); },
      false,
    );
    const { repo, services } = await createResponsesTestServices({ apiKey, dump });
    await seedChatModel(repo, {
      upstreamId: 'up_ws_host',
      modelId: 'gpt-ws-host',
      endpoints: { openaiResponses: {} },
      enabledFlags: ['openai-responses-web-search-shim'],
    });

    const harness = createTestHost();
    const call = harness.host.run(
      openaiResponsesHttp,
      {
        'http.url': 'https://gateway.local/v1/responses',
        'http.method': 'POST',
        'http.headers': [['content-type', 'application/json']],
        'http.body': jsonBytes({
          model: 'gpt-ws-host',
          input: 'search floway v8',
          tools: [{ type: 'web_search' }],
          stream: false,
        }),
        'serve.startedAt': Date.now(),
      },
      { services },
    );
    const res = await call;
    expect(res.http?.status).toBe(200);
    const body = JSON.parse(await readBodyText(harness.host, res.http?.body ?? null)) as OpenAIResponsesResultEx;
    expect(body.output.some(item => item.type === 'web_search_call' && item.status === 'completed')).toBe(true);
    expect(body.output.some(item => item.type === 'message')).toBe(true);
    expect(sawSubRequestDump).toBeUndefined();

    // Multi-round Dump v1 usage sums Round 1 (40/15) + Round 2 (80/25) = (120/40)
    expect(res.usage).toBeDefined();
    expect(res.candidate).toBeDefined();
    const observation = await harness.host.read(res.usage!);
    const totals = tokenUsageFromObservation(observation);
    expect(totals?.input).toBe(120);
    expect(totals?.output).toBe(40);
    await recordSelectedDumpMetadata(dump, res.candidate!, Promise.resolve(observation));
    dump.finalize(200, []);
    await Promise.all(dumpWrites);
    expect(dumpStubs.stored[0]?.record.meta.inputTokens).toBe(120);
    expect(dumpStubs.stored[0]?.record.meta.outputTokens).toBe(40);

    harness.host.discard(call);
    harness.host.close();
    await harness.flushBackground();
    expect(harness.errors).toEqual([]);
  });

  test('hosted alpha-search ReAct loop uses isolated sub-request services', async () => {
    let round = 0;
    let sawAlphaSubRequestDump: unknown = 'unset';
    const plugin = createMockUpstreamPlugin('custom', {
      openaiResponses: createMockUpstreamPipeline('openaiResponses', async ({ payload, scope }) => {
        round += 1;
        if (round === 1) {
          const events = responsesFunctionCallEvents(payload.model, {
            callId: 'call_alpha_1',
            name: 'web_search',
            argumentsJson: JSON.stringify({ search_query: [{ q: 'alpha query' }] }),
          });
          return {
            http: httpHead(200),
            outcome: { kind: 'stream', stream: streamFromItems(scope, events.map(value => ({ ok: true as const, value }))) },
          };
        }
        const events = responsesTextEvents(payload.model, 'Alpha search done.');
        return {
          http: httpHead(200),
          outcome: { kind: 'stream', stream: streamFromItems(scope, events.map(value => ({ ok: true as const, value }))) },
        };
      }),
    });

    const alphaSearch = createMockAlphaSearchEntry(async (_payload, subServices) => {
      sawAlphaSubRequestDump = subServices.dump;
      return {
        http: httpHead(200),
        outcome: {
          kind: 'result',
          result: { output: 'Alpha search hit summary' },
        },
      };
    });

    const { openaiResponsesHttp } = assembleResponsesPipelines({
      plugins: [plugin],
      subRequests: { alphaSearch },
    });

    installDumpStubs(initDumpStore, initDumpBroker);
    const apiKey = buildTestApiKey({ id: 'key_alpha', dumpRetentionSeconds: 3600 });
    const dump = new DumpAccumulator(
      apiKey,
      { method: 'POST', path: '/v1/responses', headers: [], bodyByteLength: 0, streamError: null },
      new Uint8Array(),
      Date.now(),
      () => {},
      false,
    );
    const { repo, services } = await createResponsesTestServices({ apiKey, dump });
    await repo.webSearchConfig.save({
      ...DEFAULT_WEB_SEARCH_CONFIG,
      passthroughOpenAiSearch: { enabled: true, upstreamId: 'up_alpha_src', model: 'gpt-alpha' },
    });
    await seedChatModel(repo, {
      upstreamId: 'up_alpha',
      modelId: 'gpt-alpha-host',
      endpoints: { openaiResponses: {} },
      enabledFlags: ['openai-responses-web-search-shim'],
    });

    const harness = createTestHost();
    const call = harness.host.run(
      openaiResponsesHttp,
      {
        'http.url': 'https://gateway.local/v1/responses',
        'http.method': 'POST',
        'http.headers': [['content-type', 'application/json']],
        'http.body': jsonBytes({
          model: 'gpt-alpha-host',
          input: 'run alpha',
          tools: [{ type: 'web_search' }],
          stream: false,
        }),
        'serve.startedAt': Date.now(),
      },
      { services },
    );
    const res = await call;
    expect(res.http?.status).toBe(200);
    expect(sawAlphaSubRequestDump).toBeUndefined();
    harness.host.discard(call);
    harness.host.close();
    await harness.flushBackground();
    expect(harness.errors).toEqual([]);
  });

  test('Round 2+ stream error and client abort during Round 2+ produce zero leak panics and honor abort-first', async () => {
    for (const mode of ['round2-stream-err', 'round2-client-abort-stream', 'round2-client-abort-scalar'] as const) {
      let round = 0;
      let releaseRound2: (() => void) | undefined;
      const round2Started = Promise.withResolvers<void>();

      const plugin = createMockUpstreamPlugin('custom', {
        openaiResponses: createMockUpstreamPipeline('openaiResponses', async ({ payload, scope }) => {
          round += 1;
          if (round === 1) {
            const events = responsesFunctionCallEvents(payload.model, {
              callId: 'call_r2',
              name: 'web_search',
              argumentsJson: JSON.stringify({ search_query: [{ q: mode }] }),
            });
            return {
              http: httpHead(200),
              outcome: { kind: 'stream', stream: streamFromItems(scope, events.map(value => ({ ok: true as const, value }))) },
            };
          }
          if (mode === 'round2-stream-err') {
            const base = responsesEnvelope(payload.model, [], { id: 'resp_r2_err', status: 'in_progress' });
            const stream = streamFromItems<OpenAIResponsesStreamEventEx>(scope, [
              { ok: true, value: { type: 'response.created', response: base, sequence_number: 0 } },
              {
                ok: false,
                error: {
                  kind: 'protocol',
                  cause: new Error('Round 2 exploded'),
                  event: {
                    notification: { type: 'error', code: 'server_error', message: 'Round 2 exploded' },
                  },
                },
              },
            ]);
            return { http: httpHead(200), outcome: { kind: 'stream', stream } };
          }
          if (mode === 'round2-client-abort-scalar') {
            round2Started.resolve();
            await new Promise<void>(resolve => {
              releaseRound2 = resolve;
              if (scope.signal.aborted) resolve();
              else scope.signal.addEventListener('abort', () => resolve(), { once: true });
            });
            // Even when upstream reports source='upstream', abort-first must classify as abort (not upstream error).
            return {
              http: httpHead(502),
              outcome: { kind: 'error', source: 'upstream', error: { error: { message: 'upstream closed on abort' } } },
            };
          }
          const base = responsesEnvelope(payload.model, [], { id: 'resp_r2_abort', status: 'in_progress' });
          const stream = scope.createStream<OpenAIResponsesStreamEventEx, { kind: 'abort'; cause: unknown }>(async function* (producer) {
            yield { ok: true, value: { type: 'response.created', response: base, sequence_number: 0 } };
            yield {
              ok: true,
              value: {
                type: 'response.output_item.added',
                output_index: 0,
                item: { type: 'message', id: 'msg_r2', role: 'assistant', status: 'in_progress', content: [] },
                sequence_number: 1,
              },
            };
            round2Started.resolve();
            await new Promise<void>(resolve => {
              releaseRound2 = resolve;
              if (producer.signal.aborted) resolve();
              else producer.signal.addEventListener('abort', () => resolve(), { once: true });
            });
            yield { ok: false, error: { kind: 'abort', cause: producer.signal.reason } };
          });
          return { http: httpHead(200), outcome: { kind: 'stream', stream } };
        }),
      });

      const localWebSearch = createMockLocalWebSearchEntry(async () => ({
        kind: 'operations',
        result: {
          action: { type: 'search', query: mode },
          results: [{ type: 'text_result', url: 'https://example.test', title: 'R2', snippet: 'ok' }],
          renderedText: 'R2: ok',
        },
      }));

      const { openaiResponsesWebSocket } = assembleResponsesPipelines({
        plugins: [plugin],
        subRequests: { localWebSearch },
      });
      const { repo, services } = await createResponsesTestServices();
      await seedChatModel(repo, {
        upstreamId: 'up_r2',
        modelId: 'gpt-r2',
        endpoints: { openaiResponses: {} },
        enabledFlags: ['openai-responses-web-search-shim'],
      });

      const harness = createTestHost();
      const call = harness.host.run(
        openaiResponsesWebSocket,
        {
          'http.headers': [],
          'serve.startedAt': Date.now(),
          'ws.message': {
            type: 'response.create',
            model: 'gpt-r2',
            input: 'go',
            tools: [{ type: 'web_search' }],
          },
          'ws.responseId': `resp_${mode}`,
        },
        { services },
      );
      const res = await call;
      expect(res.outcome.kind).toBe('stream');
      if (res.outcome.kind !== 'stream') throw new Error('expected stream');

      const cursor = harness.host.read(res.outcome.stream);
      let sawErrorKind: string | undefined;
      if (mode !== 'round2-stream-err') {
        void round2Started.promise.then(() => {
          harness.controller.abort(new Error('client-aborted-round2'));
          releaseRound2?.();
        });
      }
      for await (const item of cursor) {
        if (!item.ok) {
          sawErrorKind = item.error.kind;
          break;
        }
      }

      if (mode === 'round2-stream-err') {
        expect(sawErrorKind).toBe('protocol');
      } else {
        expect(sawErrorKind).toBe('abort');
      }

      harness.host.discard(call);
      harness.host.close();
      await harness.flushBackground();
      expect(harness.errors).toEqual([]);
    }
  });

  test('hosted image-generation ReAct loop streams partials, discards early Ok error frames without leak panics, and never swallows client aborts', async () => {
    // 1. Success path with partial image + completed image + multi-round usage
    {
      let round = 0;
      const plugin = createMockUpstreamPlugin('custom', {
        openaiResponses: createMockUpstreamPipeline('openaiResponses', async ({ payload, scope }) => {
          round += 1;
          if (round === 1) {
            const events = responsesFunctionCallEvents(
              payload.model,
              {
                callId: 'call_img_1',
                name: 'image_generation',
                argumentsJson: JSON.stringify({ prompt: 'a blue square' }),
              },
              { usage: { input_tokens: 25, output_tokens: 10, total_tokens: 35 } },
            );
            return {
              http: httpHead(200),
              outcome: { kind: 'stream', stream: streamFromItems(scope, events.map(value => ({ ok: true as const, value }))) },
            };
          }
          const events = responsesTextEvents(payload.model, 'Here is your image.', {
            usage: { input_tokens: 50, output_tokens: 15, total_tokens: 65 },
          });
          return {
            http: httpHead(200),
            outcome: { kind: 'stream', stream: streamFromItems(scope, events.map(value => ({ ok: true as const, value }))) },
          };
        }),
      });

      const imageGenerations = createMockImageGenerationsEntry(async (_payload, _services, scope) => {
        const items: OpenAIImagesStreamItem[] = [
          {
            eventName: 'image_generation.partial_image',
            data: {
              type: 'image_generation.partial_image',
              partial_image_index: 0,
              b64_json: PNG_1X1_BASE64,
              output_format: 'png',
            },
          },
          {
            eventName: 'image_generation.completed',
            data: {
              type: 'image_generation.completed',
              b64_json: PNG_1X1_BASE64,
              output_format: 'png',
            },
          },
        ];
        return {
          http: httpHead(200),
          outcome: { kind: 'stream', stream: streamFromItems(scope, items.map(value => ({ ok: true as const, value }))) },
        };
      });

      const { openaiResponsesHttp } = assembleResponsesPipelines({
        plugins: [plugin],
        subRequests: { imageGenerations },
      });
      const { repo, services } = await createResponsesTestServices();
      await seedChatModel(repo, {
        upstreamId: 'up_img',
        modelId: 'gpt-img',
        endpoints: { openaiResponses: {} },
        enabledFlags: ['openai-responses-image-generation-shim'],
      });

      const harness = createTestHost();
      const call = harness.host.run(
        openaiResponsesHttp,
        {
          'http.url': 'https://gateway.local/v1/responses',
          'http.method': 'POST',
          'http.headers': [['content-type', 'application/json']],
          'http.body': jsonBytes({
            model: 'gpt-img',
            input: 'draw a blue square',
            tools: [{ type: 'image_generation', partial_images: 1 }],
            stream: true,
          }),
          'serve.startedAt': Date.now(),
        },
        { services },
      );
      const res = await call;
      expect(res.http?.status).toBe(200);
      const sseText = await readBodyText(harness.host, res.http?.body ?? null);
      expect(sseText).toContain('response.image_generation_call.partial_image');
      expect(sseText).toContain('image_generation_call');
      expect(sseText).toContain('Here is your image.');

      const obs = await harness.host.read(res.usage!);
      expect(tokenUsageFromObservation(obs)?.input).toBe(75);
      expect(tokenUsageFromObservation(obs)?.output).toBe(25);

      harness.host.discard(call);
      harness.host.close();
      await harness.flushBackground();
      expect(harness.errors).toEqual([]);
    }

    // 2. Early Ok error event in imageGenerations stream (with trailing frames) discards cursor with ZERO leak panics
    {
      let round = 0;
      const plugin = createMockUpstreamPlugin('custom', {
        openaiResponses: createMockUpstreamPipeline('openaiResponses', async ({ payload, scope }) => {
          round += 1;
          if (round === 1) {
            const events = responsesFunctionCallEvents(payload.model, {
              callId: 'call_img_err',
              name: 'image_generation',
              argumentsJson: JSON.stringify({ prompt: 'rejected prompt' }),
            });
            return {
              http: httpHead(200),
              outcome: { kind: 'stream', stream: streamFromItems(scope, events.map(value => ({ ok: true as const, value }))) },
            };
          }
          const events = responsesTextEvents(payload.model, 'Sorry, image failed.');
          return {
            http: httpHead(200),
            outcome: { kind: 'stream', stream: streamFromItems(scope, events.map(value => ({ ok: true as const, value }))) },
          };
        }),
      });

      const imageGenerations = createMockImageGenerationsEntry(async (_payload, _services, scope) => {
        const items: OpenAIImagesStreamItem[] = [
          {
            eventName: 'error',
            data: {
              type: 'error',
              error: { type: 'invalid_request_error', code: 'content_policy_violation', message: 'Blocked' },
            },
          },
          // Trailing frame after Ok error event verifies early return discards cursor cleanly.
          {
            eventName: 'image_generation.completed',
            data: {
              type: 'image_generation.completed',
              b64_json: PNG_1X1_BASE64,
              output_format: 'png',
            },
          },
        ];
        return {
          http: httpHead(200),
          outcome: { kind: 'stream', stream: streamFromItems(scope, items.map(value => ({ ok: true as const, value }))) },
        };
      });

      const { openaiResponsesHttp } = assembleResponsesPipelines({
        plugins: [plugin],
        subRequests: { imageGenerations },
      });
      const { repo, services } = await createResponsesTestServices();
      await seedChatModel(repo, {
        upstreamId: 'up_img_err',
        modelId: 'gpt-img-err',
        endpoints: { openaiResponses: {} },
        enabledFlags: ['openai-responses-image-generation-shim'],
      });

      const harness = createTestHost();
      const call = harness.host.run(
        openaiResponsesHttp,
        {
          'http.url': 'https://gateway.local/v1/responses',
          'http.method': 'POST',
          'http.headers': [['content-type', 'application/json']],
          'http.body': jsonBytes({
            model: 'gpt-img-err',
            input: 'blocked',
            tools: [{ type: 'image_generation', partial_images: 1 }],
            stream: false,
          }),
          'serve.startedAt': Date.now(),
        },
        { services },
      );
      const res = await call;
      expect(res.http?.status).toBe(200);
      const body = JSON.parse(await readBodyText(harness.host, res.http?.body ?? null)) as OpenAIResponsesResultEx;
      expect(body.output.some(item => item.type === 'image_generation_call' && item.status === 'failed')).toBe(true);
      expect(round).toBe(2);
      harness.host.discard(call);
      harness.host.close();
      await harness.flushBackground();
      expect(harness.errors).toEqual([]);
    }

    // 3. Client aborts during image scalar error, image stream Err, and externalImageFetcher MUST NOT be swallowed!
    for (const abortCase of ['scalar-error', 'stream-err', 'external-image-fetch'] as const) {
      let rounds = 0;
      const plugin = createMockUpstreamPlugin('custom', {
        openaiResponses: createMockUpstreamPipeline('openaiResponses', async ({ payload, scope }) => {
          rounds += 1;
          const events = responsesFunctionCallEvents(payload.model, {
            callId: `call_${abortCase}`,
            name: 'image_generation',
            argumentsJson: JSON.stringify({ prompt: 'aborted' }),
          });
          return {
            http: httpHead(200),
            outcome: { kind: 'stream', stream: streamFromItems(scope, events.map(value => ({ ok: true as const, value }))) },
          };
        }),
      });

      const harness = createTestHost();
      const imageGenerations = createMockImageGenerationsEntry(async (_payload, _services, scope) => {
        if (abortCase === 'scalar-error') {
          harness.controller.abort(new Error('client-cancelled-image-scalar'));
          return {
            http: httpHead(502),
            outcome: { kind: 'error', source: 'upstream', error: { error: { message: 'aborted' } } },
          };
        }
        const stream = scope.createStream<OpenAIImagesStreamItem, { kind: 'abort'; cause: unknown }>(async function* () {
          harness.controller.abort(new Error('client-cancelled-image-stream'));
          yield { ok: false, error: { kind: 'abort', cause: harness.controller.signal.reason } };
        });
        return { http: httpHead(200), outcome: { kind: 'stream', stream } };
      });
      const imageEdits = createMockImageEditsEntry(async () => ({
        http: httpHead(501),
        outcome: { kind: 'error', source: 'local', error: { error: { message: 'should not run' } } },
      }));

      const externalImageFetcher: ExternalImageFetcher = async () => {
        const reason = new Error('client-cancelled-image-fetch');
        harness.controller.abort(reason);
        return { type: 'aborted', reason };
      };

      const { openaiResponsesWebSocket } = assembleResponsesPipelines({
        plugins: [plugin],
        subRequests: { imageGenerations, imageEdits },
      });
      const { repo, services } = await createResponsesTestServices({
        ...(abortCase === 'external-image-fetch' ? { externalImageFetcher } : {}),
      });
      await seedChatModel(repo, {
        upstreamId: 'up_img_abort',
        modelId: 'gpt-img-abort',
        endpoints: { openaiResponses: {} },
        enabledFlags: ['openai-responses-image-generation-shim'],
      });

      const call = harness.host.run(
        openaiResponsesWebSocket,
        {
          'http.headers': [],
          'serve.startedAt': Date.now(),
          'ws.message': {
            type: 'response.create',
            model: 'gpt-img-abort',
            input: abortCase === 'external-image-fetch'
              ? [{
                  type: 'message',
                  role: 'user',
                  content: [{ type: 'input_image', image_url: 'https://images.example.test/source.png', detail: 'auto' }],
                }]
              : 'abort test',
            tools: [{ type: 'image_generation', partial_images: 1 }],
          },
          'ws.responseId': `resp_abort_${abortCase}`,
        },
        { services },
      );
      const res = await call;
      if (abortCase === 'external-image-fetch') {
        expect(res.outcome.kind).toBe('error');
        expect(rounds).toBe(0);
      } else {
        expect(res.outcome.kind).toBe('stream');
        if (res.outcome.kind !== 'stream') throw new Error('expected stream');
        let terminalErrorKind: string | undefined;
        for await (const item of harness.host.read(res.outcome.stream)) {
          if (!item.ok) {
            terminalErrorKind = item.error.kind;
            break;
          }
        }
        expect(terminalErrorKind).toBe('abort');
        // Crucial: Round 2 NEVER ran because abort was NOT swallowed as a failed image_generation_call!
        expect(rounds).toBe(1);
      }

      harness.host.discard(call);
      harness.host.close();
      await harness.flushBackground();
      expect(harness.errors).toEqual([]);
    }
  });

  test('hosted-tools and all 10 transform stages preserve response canary facts', async () => {
    const base = chatFactsFor<'openaiResponses'>();
    const canary = createResponseCanary(base, 'hosted-and-transform-stages');
    const localWebSearch = createMockLocalWebSearchEntry(async () => ({
      kind: 'operations',
      result: {
        action: { type: 'search', query: 'canary' },
        results: [{ type: 'text_result', url: 'https://example.test', title: 'C', snippet: 'ok' }],
        renderedText: 'C: ok',
      },
    }));
    let round = 0;
    const ending = base.defineStage({
      name: 'hosted-canary.terminal',
      request: { needs: chatBodyEntrySlots<'openaiResponses'>() },
      return: { provides: chatBodyExitSlots<'openaiResponses'>() },
      async execute(facts, scope) {
        round += 1;
        const events = round === 1
          ? responsesFunctionCallEvents(facts.payload.model, {
              callId: 'call_canary_1',
              name: 'web_search',
              argumentsJson: JSON.stringify({ search_query: [{ q: 'canary' }] }),
            })
          : responsesTextEvents(facts.payload.model, 'canary final');
        return {
          http: httpHead(200),
          outcome: { kind: 'stream', stream: streamFromItems(scope, events.map(value => ({ ok: true as const, value }))) },
          usage: scope.createDeferred<UsageObservation>(async () => ({ kind: 'observed', usage: [] })),
        };
      },
    });
    const entry = asEntry(canary.space.compose('test.hosted-transform-canary', {
      entry: chatBodyEntrySlots<'openaiResponses'>(),
      exit: {
        ...chatBodyExitSlots<'openaiResponses'>(),
        [canary.key]: optional<symbol>(),
      },
      stages: [
        normalizeOpenAIResponsesAssistantInput,
        lowerOpenAIResponsesAgentMessage,
        lowerOpenAIResponsesStandaloneToolOutput,
        createOpenAIResponsesHostedToolsStage(defaultSubRequestEntries({ localWebSearch })),
        nullOpenAIResponsesUnresolvedFunctionCallNamespace,
        disableOpenAIResponsesReasoningOnForcedToolChoice,
        normalizeOpenAIResponsesEmptyToolsToolChoice,
        applyOpenAIResponsesRoleCompatibility,
        stripOpenAIResponsesPromptCacheKey,
        forceOpenAIResponsesStoreFalse,
        applyOpenAIResponsesAliasRules,
        canary.inject,
      ],
      ending,
    }));

    const { services } = await createResponsesTestServices();
    const harness = createTestHost();
    const call = harness.host.run(
      entry,
      {
        'http.headers': [],
        upstream: stubUpstreamSnapshot({ id: 'up_ht_c' }),
        model: stubUpstreamModelSnapshot({
          id: 'gpt-ht-c',
          endpoints: { openaiResponses: {} },
          enabledFlags: [
            'openai-responses-agent-message-shim',
            'openai-responses-standalone-tool-output-shim',
            'openai-responses-web-search-shim',
            'openai-responses-null-unresolved-function-call-namespace',
            'disable-reasoning-on-forced-tool-choice',
            'empty-tools-tool-choice-none',
            'rewrite-developer-to-system',
            'strip-prompt-cache-key',
            'openai-responses-store-false',
          ],
        }),
        aliasRules: { serviceTier: 'priority' },
        target: 'openaiResponses',
        payload: {
          model: 'gpt-ht-c',
          prompt_cache_key: 'drop-me',
          tools: [{ type: 'web_search' }],
          input: [
            { type: 'message', role: 'developer', content: 'be helpful' },
            { type: 'message', role: 'user', content: 'search canary' },
          ],
        },
      },
      { services },
    );
    const res = await call;
    assertResponseCanary(res, canary.token);
    expect(res.outcome.kind).toBe('stream');
    if (res.outcome.kind === 'stream') {
      const items = await readStreamResults(harness.host, res.outcome.stream);
      expect(items.some(item => item.ok && item.value.type === 'response.completed')).toBe(true);
    }
    expect(round).toBe(2);
    harness.host.discard(call);
    harness.host.close();
    await harness.flushBackground();
    expect(harness.errors).toEqual([]);
  });

  test('propagates Round 1 and Round 2+ usage deferred panics and Round 2+ stream panics', async () => {
    const base = chatFactsFor<'openaiResponses'>();

    for (const panicCase of ['round1-usage-panic', 'round2-usage-panic', 'round2-stream-panic'] as const) {
      let round = 0;
      const localWebSearch = createMockLocalWebSearchEntry(async () => ({
        kind: 'operations',
        result: {
          action: { type: 'search', query: panicCase },
          results: [{ type: 'text_result', url: 'https://example.test', title: 'P', snippet: 'ok' }],
          renderedText: 'P: ok',
        },
      }));
      const entry = asEntry(base.compose(`test.hosted.${panicCase}`, {
        entry: chatBodyEntrySlots<'openaiResponses'>(),
        exit: chatBodyExitSlots<'openaiResponses'>(),
        stages: [createOpenAIResponsesHostedToolsStage(defaultSubRequestEntries({ localWebSearch }))],
        ending: base.defineStage({
          name: `test.hosted.${panicCase}.end`,
          request: { needs: chatBodyEntrySlots<'openaiResponses'>() },
          return: { provides: chatBodyExitSlots<'openaiResponses'>() },
          async execute(facts, scope) {
            round += 1;
            if (round === 1) {
              const events = responsesFunctionCallEvents(facts.payload.model, {
                callId: `call_${panicCase}`,
                name: 'web_search',
                argumentsJson: JSON.stringify({ search_query: [{ q: panicCase }] }),
              });
              return {
                http: httpHead(200),
                outcome: { kind: 'stream', stream: streamFromItems(scope, events.map(value => ({ ok: true as const, value }))) },
                usage: scope.createDeferred<UsageObservation>(async () => {
                  if (panicCase === 'round1-usage-panic') throw new Error('round1-usage-boom');
                  return { kind: 'observed', usage: [] };
                }),
              };
            }
            if (panicCase === 'round2-stream-panic') {
              const stream = scope.createStream<OpenAIResponsesStreamEventEx, ProtocolStreamError>(async function* () {
                throw new Error('round2-stream-boom');
              });
              return {
                http: httpHead(200),
                outcome: { kind: 'stream', stream },
                usage: scope.createDeferred<UsageObservation>(async () => {
                  throw new Error('round2-stream-boom');
                }),
              };
            }
            const events = responsesTextEvents(facts.payload.model, 'r2 done');
            return {
              http: httpHead(200),
              outcome: { kind: 'stream', stream: streamFromItems(scope, events.map(value => ({ ok: true as const, value }))) },
              usage: scope.createDeferred<UsageObservation>(async () => {
                throw new Error('round2-usage-boom');
              }),
            };
          },
        }),
      }));

      const { services } = await createResponsesTestServices();
      const h = createTestHost();
      const call = h.host.run(
        entry,
        {
          'http.headers': [],
          upstream: stubUpstreamSnapshot({ id: 'up_p' }),
          model: stubUpstreamModelSnapshot({
            id: 'gpt-p',
            endpoints: { openaiResponses: {} },
            enabledFlags: ['openai-responses-web-search-shim'],
          }),
          target: 'openaiResponses',
          payload: {
            model: 'gpt-p',
            tools: [{ type: 'web_search' }],
            input: [{ type: 'message', role: 'user', content: 'go' }],
          },
        },
        { services },
      );
      const res = await call;
      expect(res.outcome.kind).toBe('stream');
      if (res.outcome.kind === 'stream') {
        if (panicCase === 'round2-stream-panic') {
          await expect(readStreamResults(h.host, res.outcome.stream)).rejects.toThrow('round2-stream-boom');
        } else {
          await readStreamResults(h.host, res.outcome.stream);
        }
      }
      expect(res.usage).toBeDefined();
      const expectedError = panicCase === 'round1-usage-panic'
        ? 'round1-usage-boom'
        : panicCase === 'round2-usage-panic'
          ? 'round2-usage-boom'
          : 'round2-stream-boom';
      await expect(h.host.read(res.usage!)).rejects.toThrow(expectedError);
      h.host.discard(call);
      h.host.close();
      await h.flushBackground();
      expect(h.errors).toEqual([]);
    }
  });

  test('preserves Ok error notifications, enforces abort-first on ending errors, and synthesizes server_error when scalar errors omit code', async () => {
    const base = chatFactsFor<'openaiResponses'>();

    for (const errCase of ['ok-error-notification', 'ok-error-aborted', 'scalar-no-code'] as const) {
      let round = 0;
      const localWebSearch = createMockLocalWebSearchEntry(async () => ({
        kind: 'operations',
        result: {
          action: { type: 'search', query: errCase },
          results: [{ type: 'text_result', url: 'https://example.test', title: 'E', snippet: 'ok' }],
          renderedText: 'E: ok',
        },
      }));
      const h = createTestHost();
      const entry = asEntry(base.compose(`test.hosted.${errCase}`, {
        entry: chatBodyEntrySlots<'openaiResponses'>(),
        exit: chatBodyExitSlots<'openaiResponses'>(),
        stages: [createOpenAIResponsesHostedToolsStage(defaultSubRequestEntries({ localWebSearch }))],
        ending: base.defineStage({
          name: `test.hosted.${errCase}.end`,
          request: { needs: chatBodyEntrySlots<'openaiResponses'>() },
          return: { provides: chatBodyExitSlots<'openaiResponses'>() },
          async execute(facts, scope) {
            round += 1;
            if (errCase === 'scalar-no-code') {
              if (round === 1) {
                const events = responsesFunctionCallEvents(facts.payload.model, {
                  callId: 'call_sc',
                  name: 'web_search',
                  argumentsJson: JSON.stringify({ search_query: [{ q: 'sc' }] }),
                });
                return {
                  http: httpHead(200),
                  outcome: { kind: 'stream', stream: streamFromItems(scope, events.map(value => ({ ok: true as const, value }))) },
                };
              }
              return {
                http: httpHead(500),
                outcome: { kind: 'error', source: 'upstream', error: { error: { message: 'missing code failure' } } },
              };
            }
            const created = responsesEnvelope(facts.payload.model, [], { id: 'resp_e', status: 'in_progress' });
            const stream = scope.createStream<OpenAIResponsesStreamEventEx, ProtocolStreamError>(async function* () {
              yield { ok: true, value: { type: 'response.created', response: created, sequence_number: 0 } };
              yield {
                ok: true,
                value: { type: 'error', code: 'rate_limit_exceeded', message: 'upstream rate limited', sequence_number: 1 },
              };
              if (errCase === 'ok-error-aborted') {
                h.controller.abort(new Error('client-aborted-on-ok-error'));
              }
            });
            return { http: httpHead(200), outcome: { kind: 'stream', stream } };
          },
        }),
      }));

      const { services } = await createResponsesTestServices();
      const call = h.host.run(
        entry,
        {
          'http.headers': [],
          upstream: stubUpstreamSnapshot({ id: 'up_e' }),
          model: stubUpstreamModelSnapshot({
            id: 'gpt-e',
            endpoints: { openaiResponses: {} },
            enabledFlags: ['openai-responses-web-search-shim'],
          }),
          target: 'openaiResponses',
          payload: {
            model: 'gpt-e',
            tools: [{ type: 'web_search' }],
            input: [{ type: 'message', role: 'user', content: 'go' }],
          },
        },
        { services },
      );
      const res = await call;
      expect(res.outcome.kind).toBe('stream');
      if (res.outcome.kind !== 'stream') throw new Error('expected stream');
      const items = await readStreamResults(h.host, res.outcome.stream);
      const errItem = items.find(item => !item.ok);
      expect(errItem?.ok).toBe(false);
      if (errItem && !errItem.ok) {
        if (errCase === 'ok-error-aborted') {
          expect(errItem.error.kind).toBe('abort');
        } else {
          expect(errItem.error.kind).toBe('protocol');
          const { notification, failed } = openAIResponsesFailureEvents(errItem.error);
          expect(notification).toBeDefined();
          expect(failed).toBeDefined();
          if (errCase === 'scalar-no-code') {
            expect(failed?.response.error?.code).toBe('server_error');
            expect(failed?.response.error?.message).toBe('missing code failure');
          } else {
            expect(failed?.response.error?.code).toBe('rate_limit_exceeded');
          }
        }
      }
      h.host.discard(call);
      h.host.close();
      await h.flushBackground();
      expect(h.errors).toEqual([]);
    }
  });

  test('retries imageEdits on 429 and yields abort-first when hosted sub-requests fail or end while aborted', async () => {
    {
      let round = 0;
      let editAttempts = 0;
      const plugin = createMockUpstreamPlugin('custom', {
        openaiResponses: createMockUpstreamPipeline('openaiResponses', async ({ payload, scope }) => {
          round += 1;
          if (round === 1) {
            const events = responsesFunctionCallEvents(payload.model, {
              callId: 'call_edit_1',
              name: 'image_generation',
              argumentsJson: JSON.stringify({ prompt: 'make it brighter' }),
            });
            return {
              http: httpHead(200),
              outcome: { kind: 'stream', stream: streamFromItems(scope, events.map(value => ({ ok: true as const, value }))) },
            };
          }
          const events = responsesTextEvents(payload.model, 'Edited image complete.');
          return {
            http: httpHead(200),
            outcome: { kind: 'stream', stream: streamFromItems(scope, events.map(value => ({ ok: true as const, value }))) },
          };
        }),
      });
      const imageEdits = createMockImageEditsEntry(async (_payload, _requestedModel, _services, scope) => {
        editAttempts += 1;
        if (editAttempts === 1) {
          return {
            http: httpHead(429, [['retry-after', '0']]),
            outcome: { kind: 'error', source: 'upstream', error: { error: { code: 'rate_limit_exceeded', message: 'retry once' } } },
          };
        }
        const items: OpenAIImagesStreamItem[] = [{
          eventName: 'image_edit.completed',
          data: { type: 'image_edit.completed', b64_json: PNG_1X1_BASE64, output_format: 'png' },
        }];
        return {
          http: httpHead(200),
          outcome: { kind: 'stream', stream: streamFromItems(scope, items.map(value => ({ ok: true as const, value }))) },
        };
      });
      const { openaiResponsesHttp } = assembleResponsesPipelines({
        plugins: [plugin],
        subRequests: { imageEdits },
      });
      const { repo, services } = await createResponsesTestServices();
      await seedChatModel(repo, {
        upstreamId: 'up_edit',
        modelId: 'gpt-edit',
        endpoints: { openaiResponses: {} },
        enabledFlags: ['openai-responses-image-generation-shim'],
      });
      const hEdit = createTestHost();
      const editCall = hEdit.host.run(
        openaiResponsesHttp,
        {
          'http.url': 'https://gateway.local/v1/responses',
          'http.method': 'POST',
          'http.headers': [['content-type', 'application/json']],
          'http.body': jsonBytes({
            model: 'gpt-edit',
            input: [{
              type: 'message',
              role: 'user',
              content: [{ type: 'input_image', image_url: `data:image/png;base64,${PNG_1X1_BASE64}`, detail: 'auto' }],
            }],
            tools: [{ type: 'image_generation', action: 'edit', partial_images: 1 }],
            stream: false,
          }),
          'serve.startedAt': Date.now(),
        },
        { services },
      );
      const editRes = await editCall;
      expect(editRes.http?.status).toBe(200);
      expect(editAttempts).toBe(2);
      const editBody = JSON.parse(await readBodyText(hEdit.host, editRes.http?.body ?? null)) as OpenAIResponsesResultEx;
      expect(editBody.output.some(item => item.type === 'image_generation_call' && item.status === 'completed')).toBe(true);
      hEdit.host.discard(editCall);
      hEdit.host.close();
      await hEdit.flushBackground();
      expect(hEdit.errors).toEqual([]);
    }

    for (const subAbort of ['img-ok-error', 'img-empty-eof', 'img-missing-bytes', 'alpha-bad-result', 'local-search-abort'] as const) {
      let rounds = 0;
      const h = createTestHost();
      const plugin = createMockUpstreamPlugin('custom', {
        openaiResponses: createMockUpstreamPipeline('openaiResponses', async ({ payload, scope }) => {
          rounds += 1;
          const isImg = subAbort.startsWith('img-');
          const events = responsesFunctionCallEvents(payload.model, {
            callId: `call_${subAbort}`,
            name: isImg ? 'image_generation' : 'web_search',
            argumentsJson: isImg
              ? JSON.stringify({ prompt: subAbort })
              : JSON.stringify({ search_query: [{ q: subAbort }] }),
          });
          return {
            http: httpHead(200),
            outcome: { kind: 'stream', stream: streamFromItems(scope, events.map(value => ({ ok: true as const, value }))) },
          };
        }),
      });
      const imageGenerations = createMockImageGenerationsEntry(async (_payload, _services, scope) => {
        if (subAbort === 'img-missing-bytes') {
          h.controller.abort(new Error('abort-img-missing-bytes'));
          return { http: httpHead(200), outcome: { kind: 'result', result: { data: [{}] } } };
        }
        const stream = scope.createStream<OpenAIImagesStreamItem, ProtocolStreamError>(async function* () {
          h.controller.abort(new Error(`abort-${subAbort}`));
          if (subAbort === 'img-ok-error') {
            yield {
              ok: true,
              value: {
                eventName: 'error',
                data: { type: 'error', error: { type: 'image_generation_error', code: 'server_error', message: 'aborted' } },
              },
            };
          }
        });
        return { http: httpHead(200), outcome: { kind: 'stream', stream } };
      });
      const alphaSearch = createMockAlphaSearchEntry(async () => {
        h.controller.abort(new Error('abort-alpha-bad-result'));
        return { http: httpHead(200), outcome: { kind: 'result', result: {} } };
      });
      const localWebSearch = createMockLocalWebSearchEntry(async () => {
        h.controller.abort(new Error('abort-local-search'));
        return { kind: 'abort', cause: h.controller.signal.reason };
      });

      const { openaiResponsesWebSocket } = assembleResponsesPipelines({
        plugins: [plugin],
        subRequests: { imageGenerations, alphaSearch, localWebSearch },
      });
      const { repo, services } = await createResponsesTestServices();
      if (subAbort === 'alpha-bad-result') {
        await repo.webSearchConfig.save({
          ...DEFAULT_WEB_SEARCH_CONFIG,
          passthroughOpenAiSearch: { enabled: true, upstreamId: 'up_a', model: 'gpt-a' },
        });
      }
      await seedChatModel(repo, {
        upstreamId: 'up_sub_ab',
        modelId: 'gpt-sub-ab',
        endpoints: { openaiResponses: {} },
        enabledFlags: ['openai-responses-image-generation-shim', 'openai-responses-web-search-shim'],
      });
      const call = h.host.run(
        openaiResponsesWebSocket,
        {
          'http.headers': [],
          'serve.startedAt': Date.now(),
          'ws.message': {
            type: 'response.create',
            model: 'gpt-sub-ab',
            input: 'abort subrequest',
            tools: [subAbort.startsWith('img-') ? { type: 'image_generation', partial_images: 1 } : { type: 'web_search' }],
          },
        },
        { services },
      );
      const res = await call;
      expect(res.outcome.kind).toBe('stream');
      if (res.outcome.kind !== 'stream') throw new Error('expected stream');
      const items = await readStreamResults(h.host, res.outcome.stream);
      const errItem = items.find(item => !item.ok);
      expect(errItem?.ok).toBe(false);
      if (errItem && !errItem.ok) expect(errItem.error.kind).toBe('abort');
      expect(rounds).toBe(1);
      h.host.discard(call);
      h.host.close();
      await h.flushBackground();
      expect(h.errors).toEqual([]);
    }
  });

  test('shares parent pageCache between open and find across hosted web search sub-requests', async () => {
    let round = 0;
    const seenCaches: unknown[] = [];
    const plugin = createMockUpstreamPlugin('custom', {
      openaiResponses: createMockUpstreamPipeline('openaiResponses', async ({ payload, scope }) => {
        round += 1;
        if (round === 1) {
          const events = responsesFunctionCallEvents(payload.model, {
            callId: 'call_open',
            name: 'web_search',
            argumentsJson: JSON.stringify({ open: [{ ref_id: 'https://docs.example.test/page' }] }),
          });
          return {
            http: httpHead(200),
            outcome: { kind: 'stream', stream: streamFromItems(scope, events.map(value => ({ ok: true as const, value }))) },
          };
        }
        if (round === 2) {
          const events = responsesFunctionCallEvents(payload.model, {
            callId: 'call_find',
            name: 'web_search',
            argumentsJson: JSON.stringify({ find: [{ ref_id: 'https://docs.example.test/page', pattern: 'v8' }] }),
          });
          return {
            http: httpHead(200),
            outcome: { kind: 'stream', stream: streamFromItems(scope, events.map(value => ({ ok: true as const, value }))) },
          };
        }
        const events = responsesTextEvents(payload.model, 'Found v8 in cached page.');
        return {
          http: httpHead(200),
          outcome: { kind: 'stream', stream: streamFromItems(scope, events.map(value => ({ ok: true as const, value }))) },
        };
      }),
    });
    const localWebSearch = createMockLocalWebSearchEntry(async (req, subServices) => {
      seenCaches.push(subServices.localWebSearch.pageCache);
      if (req.kind === 'operations' && req.operations.kind === 'single' && req.operations.operation.kind === 'open') {
        const content = 'Floway pipeline v8 architecture';
        subServices.localWebSearch.pageCache.set('https://docs.example.test/page', {
          content,
          truncated: false,
          fullContentBytes: content.length,
          title: 'Docs',
        });
        return {
          kind: 'operations',
          result: {
            action: { type: 'open_page', url: 'https://docs.example.test/page' },
            results: [],
            renderedText: content,
          },
        };
      }
      const cached = subServices.localWebSearch.pageCache.get('https://docs.example.test/page');
      expect(cached?.content).toContain('v8');
      return {
        kind: 'operations',
        result: {
          action: { type: 'find_in_page', url: 'https://docs.example.test/page', pattern: 'v8' },
          results: [],
          renderedText: cached?.content ?? 'miss',
        },
      };
    });
    const { openaiResponsesHttp } = assembleResponsesPipelines({
      plugins: [plugin],
      subRequests: { localWebSearch },
    });
    const { repo, services } = await createResponsesTestServices();
    await seedChatModel(repo, {
      upstreamId: 'up_cache',
      modelId: 'gpt-cache',
      endpoints: { openaiResponses: {} },
      enabledFlags: ['openai-responses-web-search-shim'],
    });
    const hCache = createTestHost();
    const cacheCall = hCache.host.run(
      openaiResponsesHttp,
      {
        'http.url': 'https://gateway.local/v1/responses',
        'http.method': 'POST',
        'http.headers': [['content-type', 'application/json']],
        'http.body': jsonBytes({
          model: 'gpt-cache',
          input: 'open then find',
          tools: [{ type: 'web_search' }],
          stream: false,
        }),
        'serve.startedAt': Date.now(),
      },
      { services },
    );
    const cacheRes = await cacheCall;
    expect(cacheRes.http?.status).toBe(200);
    expect(seenCaches).toHaveLength(2);
    expect(seenCaches[0]).toBe(services.localWebSearch.pageCache);
    expect(seenCaches[1]).toBe(services.localWebSearch.pageCache);
    hCache.host.discard(cacheCall);
    hCache.host.close();
    await hCache.flushBackground();
    expect(hCache.errors).toEqual([]);
  });
});
