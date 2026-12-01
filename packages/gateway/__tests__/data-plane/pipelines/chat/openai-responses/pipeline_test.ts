import { describe, expect, test } from 'vitest';

import {
  assembleResponsesPipelines,
  createResponsesTestServices,
  responsesEnvelope,
  responsesTextEvents,
} from './helpers.ts';
import {
  chatBodyEntrySlots,
  chatBodyExitSlots,
  chatFactsFor,
  type ChatDelivery,
} from '../../../../../src/data-plane/pipelines/chat/common/facts.ts';
import { analyzeOpenAIResponsesAffinity } from '../../../../../src/data-plane/pipelines/chat/openai-responses/lib/affinity/ingress.ts';
import {
  collectOpenAIResponsesCompactionTurn,
  createCompactionTurnTracker,
  simulateOpenAIResponsesCompaction,
} from '../../../../../src/data-plane/pipelines/chat/openai-responses/lib/compaction.ts';
import { openaiResponsesFacts } from '../../../../../src/data-plane/pipelines/chat/openai-responses/lib/facts.ts';
import { openAIResponsesSseFrames } from '../../../../../src/data-plane/pipelines/chat/openai-responses/lib/http-stream-frames.ts';
import { projectOpenAIResponsesCollaboration } from '../../../../../src/data-plane/pipelines/chat/openai-responses/lib/items/collaboration.ts';
import { lowerOpenAIResponsesStandaloneOutputInput } from '../../../../../src/data-plane/pipelines/chat/openai-responses/lib/items/standalone-tool-output-content.ts';
import {
  OPENAI_RESPONSES_REASONING_INCLUDED_HEADER,
  OPENAI_RESPONSES_REASONING_INCLUDED_VALUE,
} from '../../../../../src/data-plane/pipelines/chat/openai-responses/lib/response-headers.ts';
import { openAIResponsesFailureEvents } from '../../../../../src/data-plane/pipelines/chat/openai-responses/lib/stream-error.ts';
import { openaiResponsesAffinityOutput } from '../../../../../src/data-plane/pipelines/chat/openai-responses/stages/affinity-output.ts';
import { applyOpenAIResponsesCollaboration } from '../../../../../src/data-plane/pipelines/chat/openai-responses/stages/apply-collaboration.ts';
import { openAIResponsesWebSocketClientOutput } from '../../../../../src/data-plane/pipelines/chat/openai-responses/stages/client-output-websocket.ts';
import { openAIResponsesHttpClientOutput } from '../../../../../src/data-plane/pipelines/chat/openai-responses/stages/client-output.ts';
import { compactOpenAIResponsesHistory } from '../../../../../src/data-plane/pipelines/chat/openai-responses/stages/compact-history.ts';
import { encodeOpenAIResponsesWebSocket } from '../../../../../src/data-plane/pipelines/chat/openai-responses/stages/encode-websocket.ts';
import { encodeOpenAIResponses } from '../../../../../src/data-plane/pipelines/chat/openai-responses/stages/encode.ts';
import { normalizeOpenAIResponsesExclusiveCachedTokens } from '../../../../../src/data-plane/pipelines/chat/openai-responses/stages/normalize-exclusive-cached-tokens.ts';
import { routeOpenAIResponses } from '../../../../../src/data-plane/pipelines/chat/openai-responses/stages/route.ts';
import { serializeOpenAIResponsesItems } from '../../../../../src/data-plane/pipelines/chat/openai-responses/stages/serialize-stream-items.ts';
import { OpenAIResponsesInterruption } from '../../../../../src/data-plane/pipelines/chat/openai-responses/websocket.ts';
import type { UsageObservation } from '../../../../../src/data-plane/pipelines/common/facts.ts';
import { AffinityCodec } from '../../../../../src/data-plane/pipelines/common/lib/affinity.ts';
import type { GatewayServices } from '../../../../../src/data-plane/pipelines/common/services.ts';
import { DumpAccumulator } from '../../../../../src/dump/accumulator.ts';
import { initDumpBroker, initDumpStore } from '../../../../../src/dump/registry.ts';
import { installDumpStubs } from '../../../../dump/test-fixtures.ts';
import { buildTestApiKey, createTestHost, httpHead } from '../../common/helpers.ts';
import {
  anthropicTextEvents,
  createMockUpstreamPipeline,
  createMockUpstreamPlugin,
  jsonBytes,
  readBodyText,
  readStreamResults,
  seedChatModel,
  streamFromItems,
  usageMetric,
} from '../common/helpers.ts';
import { getHeader, type HttpHeaders } from '@floway-dev/http';
import { asEntry, defineFacts, optional, required, type Deferred } from '@floway-dev/pipeline';
import { parseJSONWithRawNumbers, type AliasRules } from '@floway-dev/protocols/common';
import type { GeminiGenerateContentStreamEvent } from '@floway-dev/protocols/gemini-generate-content';
import type { OpenAIChatCompletionsStreamEvent } from '@floway-dev/protocols/openai-chat-completions';
import {
  OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE,
  type CanonicalOpenAIResponsesInputItem,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesResultEx,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import { assertResponseCanary, createResponseCanary, stubUpstreamModelSnapshot, stubUpstreamSnapshot } from '@floway-dev/test-utils';
import type { ChatTargetApi, ProtocolStreamError, UpstreamModelSnapshot, UpstreamOutcome, UpstreamSnapshot } from '@floway-dev/upstream';

describe('openaiResponses pipeline', () => {
  test('native HTTP streaming (/v1/responses and /backend-api/codex/responses), non-streaming collection, and exclusive cached tokens before metering', async () => {
    const seenPaths: string[] = [];
    const plugin = createMockUpstreamPlugin('custom', {
      openaiResponses: createMockUpstreamPipeline('openaiResponses', async ({ payload, scope }) => {
        seenPaths.push(payload.model);
        const events = responsesTextEvents(payload.model, 'Hello Responses', {
          id: 'resp_up_1',
          usage: {
            input_tokens: 100,
            output_tokens: 20,
            total_tokens: 150,
            input_tokens_details: { cached_tokens: 30 },
          },
        });
        return {
          http: httpHead(200, [], performance.now()),
          outcome: { kind: 'stream', stream: streamFromItems(scope, events.map(value => ({ ok: true as const, value }))) },
        };
      }),
    });

    const { openaiResponsesHttp } = assembleResponsesPipelines({ plugins: [plugin] });
    const { repo, apiKey, services } = await createResponsesTestServices();
    await seedChatModel(repo, {
      upstreamId: 'up_resp',
      modelId: 'gpt-resp',
      endpoints: { openaiResponses: {} },
      enabledFlags: ['usage-exclusive-cached-tokens'],
    });

    // Streaming on /v1/responses
    const hStream = createTestHost();
    const streamCall = hStream.host.run(
      openaiResponsesHttp,
      {
        'http.url': 'https://gateway.local/v1/responses',
        'http.method': 'POST',
        'http.headers': [['content-type', 'application/json']],
        'http.body': jsonBytes({ model: 'gpt-resp', input: 'hello', stream: true }),
        'serve.startedAt': Date.now(),
      },
      { services },
    );
    const streamRes = await streamCall;
    expect(streamRes.http?.status).toBe(200);
    expect(getHeader(streamRes.http?.headers ?? [], OPENAI_RESPONSES_REASONING_INCLUDED_HEADER))
      .toBe(OPENAI_RESPONSES_REASONING_INCLUDED_VALUE);
    const sseText = await readBodyText(hStream.host, streamRes.http?.body ?? null);
    expect(sseText).toContain('event: response.completed');
    expect(sseText).toContain('Hello Responses');
    expect(sseText).toContain('data: [DONE]');
    hStream.host.discard(streamCall);
    hStream.host.close();
    await hStream.flushBackground();
    expect(hStream.errors).toEqual([]);

    // Non-streaming collection on /backend-api/codex/responses
    const { services: collectServices } = await createResponsesTestServices({ repo, apiKey });
    const hCollect = createTestHost();
    const collectCall = hCollect.host.run(
      openaiResponsesHttp,
      {
        'http.url': 'https://gateway.local/backend-api/codex/responses',
        'http.method': 'POST',
        'http.headers': [['content-type', 'application/json']],
        'http.body': jsonBytes({ model: 'gpt-resp', input: 'hello', stream: false }),
        'serve.startedAt': Date.now(),
      },
      { services: collectServices },
    );
    const collectRes = await collectCall;
    expect(collectRes.http?.status).toBe(200);
    expect(getHeader(collectRes.http?.headers ?? [], OPENAI_RESPONSES_REASONING_INCLUDED_HEADER))
      .toBe(OPENAI_RESPONSES_REASONING_INCLUDED_VALUE);
    const body = JSON.parse(await readBodyText(hCollect.host, collectRes.http?.body ?? null)) as OpenAIResponsesResultEx;
    expect(body.status).toBe('completed');
    // Exclusive cached tokens (100 + 30 = 130) normalized before client output & metering.
    expect(body.usage?.input_tokens).toBe(130);
    expect(body.usage?.input_tokens_details?.cached_tokens).toBe(30);
    hCollect.host.discard(collectCall);
    hCollect.host.close();
    await hCollect.flushBackground();
    expect(hCollect.errors).toEqual([]);

    expect(seenPaths).toEqual(['gpt-resp', 'gpt-resp']);
    const usageRecords = await repo.usage.listAll();
    expect(usageRecords.length).toBe(1);
    // 2 requests x (100 non-cached input, 30 cache read, 20 output)
    expect(usageMetric(usageRecords[0], 'input_tokens')).toBe(200);
    expect(usageMetric(usageRecords[0], 'input_cache_read_tokens')).toBe(60);
    expect(usageMetric(usageRecords[0], 'output_tokens')).toBe(40);
  });

  test('non-streaming error classification maps api_error to 500 and overloaded_error to 503', async () => {
    const plugin = createMockUpstreamPlugin('custom', {
      openaiResponses: createMockUpstreamPipeline('openaiResponses', async ({ payload, scope }) => {
        const firstInput = payload.input[0];
        const code = firstInput?.type === 'message' && typeof firstInput.content === 'string'
          ? firstInput.content
          : 'api_error';
        const errorEvent: OpenAIResponsesStreamEventEx = {
          type: 'error',
          code,
          message: `Upstream ${code}`,
        };
        const stream = streamFromItems<OpenAIResponsesStreamEventEx>(scope, [
          {
            ok: false,
            error: {
              kind: 'protocol',
              cause: new Error(`Upstream ${code}`),
              event: { notification: errorEvent },
            },
          },
        ]);
        return { http: httpHead(200), outcome: { kind: 'stream', stream } };
      }),
    });

    const { openaiResponsesHttp } = assembleResponsesPipelines({ plugins: [plugin] });
    const { repo, apiKey } = await createResponsesTestServices();
    await seedChatModel(repo, {
      upstreamId: 'up_err',
      modelId: 'gpt-err',
      endpoints: { openaiResponses: {} },
    });

    for (const [code, expectedStatus] of [['api_error', 500], ['overloaded_error', 503]] as const) {
      const { services: runServices } = await createResponsesTestServices({ repo, apiKey });
      const harness = createTestHost();
      const call = harness.host.run(
        openaiResponsesHttp,
        {
          'http.url': 'https://gateway.local/v1/responses',
          'http.method': 'POST',
          'http.headers': [['content-type', 'application/json']],
          'http.body': jsonBytes({
            model: 'gpt-err',
            stream: false,
            input: [{ type: 'message', role: 'user', content: code }],
          }),
          'serve.startedAt': Date.now(),
        },
        { services: runServices },
      );
      const res = await call;
      expect(res.http?.status).toBe(expectedStatus);
      const parsed = JSON.parse(await readBodyText(harness.host, res.http?.body ?? null)) as { code?: string };
      expect(parsed.code).toBe(code);
      harness.host.discard(call);
      harness.host.close();
      await harness.flushBackground();
      expect(harness.errors).toEqual([]);
    }
  });

  test('stateful previous_response_id, store: false, item_reference hydration, and previous_response_not_found 400', async () => {
    const seenInputs: CanonicalOpenAIResponsesPayload['input'][] = [];
    const plugin = createMockUpstreamPlugin('custom', {
      openaiResponses: createMockUpstreamPipeline('openaiResponses', async ({ payload, scope }) => {
        seenInputs.push(payload.input);
        const turn = seenInputs.length;
        const events = responsesTextEvents(payload.model, `reply-${turn}`, {
          id: `resp_up_${turn}`,
          itemId: `msg_up_${turn}`,
        });
        return {
          http: httpHead(200),
          outcome: { kind: 'stream', stream: streamFromItems(scope, events.map(value => ({ ok: true as const, value }))) },
        };
      }),
    });

    const { openaiResponsesHttp } = assembleResponsesPipelines({ plugins: [plugin] });
    const { repo, apiKey, services } = await createResponsesTestServices();
    await seedChatModel(repo, {
      upstreamId: 'up_state',
      modelId: 'gpt-state',
      endpoints: { openaiResponses: {} },
    });

    // Turn 1 with store: true (default)
    const h1 = createTestHost();
    const call1 = h1.host.run(
      openaiResponsesHttp,
      {
        'http.url': 'https://gateway.local/v1/responses',
        'http.method': 'POST',
        'http.headers': [['content-type', 'application/json']],
        'http.body': jsonBytes({ model: 'gpt-state', input: 'turn-1', stream: false }),
        'serve.startedAt': Date.now(),
      },
      { services },
    );
    const res1 = await call1;
    expect(res1.http?.status).toBe(200);
    const body1 = JSON.parse(await readBodyText(h1.host, res1.http?.body ?? null)) as OpenAIResponsesResultEx;
    expect(body1.store).toBe(true);
    const firstMsgId = body1.output.find(item => item.type === 'message')?.id;
    expect(typeof firstMsgId).toBe('string');
    h1.host.discard(call1);
    h1.host.close();
    await h1.flushBackground();
    expect(h1.errors).toEqual([]);

    // Turn 2 referencing previous_response_id
    const { services: services2 } = await createResponsesTestServices({ repo, apiKey });
    const h2 = createTestHost();
    const call2 = h2.host.run(
      openaiResponsesHttp,
      {
        'http.url': 'https://gateway.local/v1/responses',
        'http.method': 'POST',
        'http.headers': [['content-type', 'application/json']],
        'http.body': jsonBytes({
          model: 'gpt-state',
          previous_response_id: body1.id,
          input: 'turn-2',
          stream: false,
          store: false,
        }),
        'serve.startedAt': Date.now(),
      },
      { services: services2 },
    );
    const res2 = await call2;
    expect(res2.http?.status).toBe(200);
    const body2 = JSON.parse(await readBodyText(h2.host, res2.http?.body ?? null)) as OpenAIResponsesResultEx;
    expect(body2.store).toBe(false);
    // Upstream received hydrated turn-1 input + reply-1 output + turn-2 input
    expect(seenInputs[1]!.length).toBeGreaterThanOrEqual(3);
    h2.host.discard(call2);
    h2.host.close();
    await h2.flushBackground();
    expect(h2.errors).toEqual([]);

    // Turn 3 referencing item_reference from turn 1
    const { services: services3 } = await createResponsesTestServices({ repo, apiKey });
    const h3 = createTestHost();
    const call3 = h3.host.run(
      openaiResponsesHttp,
      {
        'http.url': 'https://gateway.local/v1/responses',
        'http.method': 'POST',
        'http.headers': [['content-type', 'application/json']],
        'http.body': jsonBytes({
          model: 'gpt-state',
          input: [{ type: 'item_reference', id: firstMsgId! }, { type: 'message', role: 'user', content: 'turn-3' }],
          stream: false,
        }),
        'serve.startedAt': Date.now(),
      },
      { services: services3 },
    );
    const res3 = await call3;
    expect(res3.http?.status).toBe(200);
    expect(seenInputs[2]![0]?.type).toBe('message');
    h3.host.discard(call3);
    h3.host.close();
    await h3.flushBackground();
    expect(h3.errors).toEqual([]);

    // Missing previous_response_id (including unstored turn-2 ID) returns verbatim 400 envelope
    const { services: services4 } = await createResponsesTestServices({ repo, apiKey });
    const h4 = createTestHost();
    const call4 = h4.host.run(
      openaiResponsesHttp,
      {
        'http.url': 'https://gateway.local/v1/responses',
        'http.method': 'POST',
        'http.headers': [['content-type', 'application/json']],
        'http.body': jsonBytes({
          model: 'gpt-state',
          previous_response_id: body2.id,
          input: 'turn-4',
          stream: false,
        }),
        'serve.startedAt': Date.now(),
      },
      { services: services4 },
    );
    const res4 = await call4;
    expect(res4.http?.status).toBe(400);
    const err4 = JSON.parse(await readBodyText(h4.host, res4.http?.body ?? null)) as {
      error: { code: string; param: string; message: string };
    };
    expect(err4.error.code).toBe('previous_response_not_found');
    expect(err4.error.param).toBe('previous_response_id');
    expect(err4.error.message).toBe(`Previous response with id '${body2.id}' not found.`);
    h4.host.discard(call4);
    h4.host.close();
    await h4.flushBackground();
    expect(h4.errors).toEqual([]);
  });

  test('mid-stream panic emits OpenAI SSE error + response.failed + [DONE] and records dump failure', async () => {
    const plugin = createMockUpstreamPlugin('custom', {
      openaiResponses: createMockUpstreamPipeline('openaiResponses', async ({ payload, scope }) => {
        const base = responsesEnvelope(payload.model, [], { id: 'resp_panic', status: 'in_progress' });
        const stream = scope.createStream<OpenAIResponsesStreamEventEx, never>(async function* () {
          yield { ok: true, value: { type: 'response.created', response: base, sequence_number: 0 } };
          throw new Error('simulated mid-stream explosion');
        });
        return { http: httpHead(200), outcome: { kind: 'stream', stream } };
      }),
    });

    const { openaiResponsesHttp } = assembleResponsesPipelines({ plugins: [plugin] });
    const dumpStubs = installDumpStubs(initDumpStore, initDumpBroker);
    const dumpWrites: Promise<unknown>[] = [];
    const apiKey = buildTestApiKey({ id: 'key_panic', dumpRetentionSeconds: 3600 });
    const dump = new DumpAccumulator(
      apiKey,
      { method: 'POST', path: '/v1/responses', headers: [], bodyByteLength: 0, streamError: null },
      new Uint8Array(),
      Date.now(),
      work => { dumpWrites.push(work); },
      true,
    );
    const { repo, services } = await createResponsesTestServices({ apiKey, dump });
    await seedChatModel(repo, {
      upstreamId: 'up_panic',
      modelId: 'gpt-panic',
      endpoints: { openaiResponses: {} },
    });

    const harness = createTestHost();
    const call = harness.host.run(
      openaiResponsesHttp,
      {
        'http.url': 'https://gateway.local/v1/responses',
        'http.method': 'POST',
        'http.headers': [['content-type', 'application/json']],
        'http.body': jsonBytes({ model: 'gpt-panic', input: 'explode', stream: true }),
        'serve.startedAt': Date.now(),
      },
      { services },
    );
    const res = await call;
    expect(res.http?.status).toBe(200);
    const sseText = await readBodyText(harness.host, res.http?.body ?? null);
    expect(sseText).toContain('event: error');
    expect(sseText).toContain('simulated mid-stream explosion');
    expect(sseText).toContain('event: response.failed');
    expect(sseText).toContain('data: [DONE]');
    harness.host.discard(call);
    harness.host.close();
    await harness.flushBackground();
    // Detached telemetry tasks observe the rejected usage deferred from the simulated panic; zero leak panics.
    expect(harness.errors.every(err => err instanceof Error && err.message === 'simulated mid-stream explosion')).toBe(true);
    dump.finalize(200, []);
    await Promise.all(dumpWrites);
    expect(dumpStubs.stored[0]?.record.meta.error).not.toBeNull();
  });

  test('204 null-body status discards stream without leak panic, and 200 in-band error records performance failure with zero billed requests', async () => {
    const plugin = createMockUpstreamPlugin('custom', {
      openaiResponses: createMockUpstreamPipeline('openaiResponses', async ({ payload, scope }) => {
        const first = payload.input[0];
        const mode = first?.type === 'message' && typeof first.content === 'string'
          ? first.content
          : '204';
        if (mode === '204') {
          const events = responsesTextEvents(payload.model, 'ignored');
          return {
            http: httpHead(204),
            outcome: { kind: 'stream', stream: streamFromItems(scope, events.map(value => ({ ok: true as const, value }))) },
          };
        }
        const failed = responsesEnvelope(payload.model, [], {
          id: 'resp_inband_fail',
          status: 'failed',
          error: { code: 'server_error', message: 'In-band failure' },
        });
        const events: OpenAIResponsesStreamEventEx[] = mode === 'incomplete-error'
          ? [
              { type: 'response.created', response: responsesEnvelope(payload.model, [], { id: 'resp_inc_err', status: 'in_progress' }), sequence_number: 0 },
              {
                type: 'response.incomplete',
                response: responsesEnvelope(payload.model, [], {
                  id: 'resp_inc_err',
                  status: 'incomplete',
                  error: { code: 'server_error', message: 'Incomplete with error' },
                }),
                sequence_number: 1,
              },
            ]
          : [
              { type: 'response.created', response: responsesEnvelope(payload.model, [], { id: 'resp_inband_fail', status: 'in_progress' }), sequence_number: 0 },
              { type: 'response.failed', response: failed, sequence_number: 1 },
            ];
        return {
          http: httpHead(200),
          outcome: { kind: 'stream', stream: streamFromItems(scope, events.map(value => ({ ok: true as const, value }))) },
        };
      }),
    });

    const { openaiResponsesHttp } = assembleResponsesPipelines({ plugins: [plugin] });
    const { repo, services } = await createResponsesTestServices();
    await seedChatModel(repo, {
      upstreamId: 'up_inband',
      modelId: 'gpt-inband',
      endpoints: { openaiResponses: {} },
    });

    // 204 null-body status
    const h204 = createTestHost();
    const call204 = h204.host.run(
      openaiResponsesHttp,
      {
        'http.url': 'https://gateway.local/v1/responses',
        'http.method': 'POST',
        'http.headers': [['content-type', 'application/json']],
        'http.body': jsonBytes({ model: 'gpt-inband', input: [{ type: 'message', role: 'user', content: '204' }], stream: true }),
        'serve.startedAt': Date.now(),
      },
      { services },
    );
    const res204 = await call204;
    expect(res204.http?.status).toBe(204);
    expect(res204.http?.body).toBeNull();
    h204.host.discard(call204);
    h204.host.close();
    await h204.flushBackground();
    expect(h204.errors).toEqual([]);

    // Reset repo usage/perf via a separate key for clean in-band assertions
    const { repo: repoErr, apiKey: apiKeyErr } = await createResponsesTestServices();
    await seedChatModel(repoErr, {
      upstreamId: 'up_inband',
      modelId: 'gpt-inband',
      endpoints: { openaiResponses: {} },
    });

    for (const mode of ['failed', 'incomplete-error'] as const) {
      const { services: servicesErr } = await createResponsesTestServices({ repo: repoErr, apiKey: apiKeyErr });
      const harness = createTestHost();
      const call = harness.host.run(
        openaiResponsesHttp,
        {
          'http.url': 'https://gateway.local/v1/responses',
          'http.method': 'POST',
          'http.headers': [['content-type', 'application/json']],
          'http.body': jsonBytes({
            model: 'gpt-inband',
            input: [{ type: 'message', role: 'user', content: mode }],
            stream: true,
          }),
          'serve.startedAt': Date.now(),
        },
        { services: servicesErr },
      );
      const res = await call;
      expect(res.http?.status).toBe(200);
      await readBodyText(harness.host, res.http?.body ?? null);
      harness.host.discard(call);
      harness.host.close();
      await harness.flushBackground();
      expect(harness.errors).toEqual([]);
    }

    const perfRows = await repoErr.performance.listAll();
    expect(perfRows.length).toBe(1);
    expect(perfRows[0]?.requests).toBe(2);
    expect((perfRows[0]?.errorsNoOutput ?? 0) + (perfRows[0]?.errorsWithOutput ?? 0)).toBe(2);
    const usageRows = await repoErr.usage.listAll();
    expect(usageRows).toEqual([]);
  });

  test('affinity-output discards trailing unclosed source non-blockingly without hanging or leaking', async () => {
    const space = defineFacts<
      { upstream: UpstreamSnapshot; model: UpstreamModelSnapshot; aliasRules: AliasRules },
      { outcome: UpstreamOutcome<'openaiResponses'> },
      typeof services
    >();
    const neverEnding = Promise.withResolvers<void>();
    const ending = space.defineStage({
      name: 'test.trailing-stream',
      request: {
        needs: {
          upstream: required<UpstreamSnapshot>(),
          model: required<UpstreamModelSnapshot>(),
        },
      },
      return: {
        provides: {
          outcome: required<UpstreamOutcome<'openaiResponses'>>(),
        },
      },
      async execute(_facts, scope) {
        const events = responsesTextEvents('gpt-aff', 'done-early');
        const stream = scope.createStream<OpenAIResponsesStreamEventEx, never>(async function* (producer) {
          for (const event of events) yield { ok: true, value: event };
          // Simulate an upstream stream that stays open after response.completed until aborted/discarded.
          await Promise.race([
            neverEnding.promise,
            new Promise<void>(resolve => {
              if (producer.signal.aborted) resolve();
              else producer.signal.addEventListener('abort', () => resolve(), { once: true });
            }),
          ]);
        });
        return { outcome: { kind: 'stream', stream } };
      },
    });
    const { services } = await createResponsesTestServices();
    const pipeline = asEntry(space.compose('test.affinity-nonblocking', {
      entry: {
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        aliasRules: optional<AliasRules>(),
      },
      exit: { outcome: required<UpstreamOutcome<'openaiResponses'>>() },
      stages: [openaiResponsesAffinityOutput],
      ending,
    }));

    const harness = createTestHost();
    const call = harness.host.run(
      pipeline,
      {
        upstream: stubUpstreamSnapshot({ id: 'up_aff' }),
        model: stubUpstreamModelSnapshot({ id: 'gpt-aff', endpoints: { openaiResponses: {} } }),
      },
      { services },
    );
    const res = await call;
    expect(res.outcome.kind).toBe('stream');
    if (res.outcome.kind !== 'stream') throw new Error('expected stream');

    const observed = await readStreamResults(harness.host, res.outcome.stream);
    expect(observed.some(item => item.ok && item.value.type === 'response.completed')).toBe(true);
    // Notice we reached here WITHOUT resolving neverEnding!
    neverEnding.resolve();
    harness.host.discard(call);
    harness.host.close();
    await harness.flushBackground();
    expect(harness.errors).toEqual([]);
  });

  test('WebSocket entry strips auth headers, serves warmup with synthetic reasoning carrier, supports stateful continuation, and handles OpenAIResponsesInterruption', async () => {
    const receivedHeaders: HttpHeaders[] = [];
    let unblockSlowTurn: (() => void) | undefined;
    const plugin = createMockUpstreamPlugin('custom', {
      openaiResponses: createMockUpstreamPipeline('openaiResponses', async ({ headers, payload, scope }) => {
        receivedHeaders.push(headers);
        const last = payload.input.at(-1);
        const text = last?.type === 'message' && typeof last.content === 'string'
          ? last.content
          : '';
        if (text === 'interrupt-me') {
          const base = responsesEnvelope(payload.model, [], { id: 'resp_ws_slow', status: 'in_progress' });
          const stream = scope.createStream<OpenAIResponsesStreamEventEx, { kind: 'abort'; cause: unknown }>(async function* (producer) {
            yield { ok: true, value: { type: 'response.created', response: base, sequence_number: 0 } };
            yield {
              ok: true,
              value: {
                type: 'response.output_item.added',
                output_index: 0,
                item: { type: 'message', id: 'msg_in_flight', role: 'assistant', status: 'in_progress', content: [] },
                sequence_number: 1,
              },
            };
            await new Promise<void>(resolve => {
              unblockSlowTurn = resolve;
              if (producer.signal.aborted) resolve();
              else producer.signal.addEventListener('abort', () => resolve(), { once: true });
            });
            yield { ok: false, error: { kind: 'abort', cause: producer.signal.reason } };
          });
          return { http: httpHead(200), outcome: { kind: 'stream', stream } };
        }
        const events = responsesTextEvents(payload.model, `ws-ok:${payload.input.length}`, { id: 'resp_ws_2' });
        return {
          http: httpHead(200),
          outcome: { kind: 'stream', stream: streamFromItems(scope, events.map(value => ({ ok: true as const, value }))) },
        };
      }),
    });

    const { openaiResponsesWebSocket } = assembleResponsesPipelines({ plugins: [plugin] });
    const { repo, apiKey, services: warmServices } = await createResponsesTestServices();
    await seedChatModel(repo, {
      upstreamId: 'up_ws',
      modelId: 'gpt-ws',
      endpoints: { openaiResponses: {} },
    });

    // 1. Warmup turn (generate: false) produces synthetic reasoning carrier and commits snapshot
    const hWarm = createTestHost();
    const warmCall = hWarm.host.run(
      openaiResponsesWebSocket,
      {
        'http.headers': [['authorization', 'Bearer secret'], ['x-api-key', 'secret-key'], ['x-custom', 'keep']],
        'serve.startedAt': Date.now(),
        'ws.message': { type: 'response.create', model: 'gpt-ws', generate: false, input: 'prewarm' },
        'ws.responseId': 'resp_prewarm_1',
      },
      { services: warmServices },
    );
    const warmRes = await warmCall;
    expect(warmRes.outcome.kind).toBe('stream');
    if (warmRes.outcome.kind !== 'stream') throw new Error('expected warmup stream');
    const warmEvents = await readStreamResults(hWarm.host, warmRes.outcome.stream);
    const warmCompleted = warmEvents.find(item => item.ok && item.value.type === 'response.completed');
    expect(warmCompleted?.ok).toBe(true);
    if (warmCompleted?.ok && warmCompleted.value.type === 'response.completed') {
      expect(warmCompleted.value.response.id).toBe('resp_prewarm_1');
      expect(warmCompleted.value.response.output.map(item => item.type)).toEqual(['reasoning']);
      expect(warmCompleted.value.response.usage).toEqual({
        input_tokens: 0,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens: 0,
        output_tokens_details: { reasoning_tokens: 0 },
        total_tokens: 0,
      });
    }
    expect(receivedHeaders).toEqual([]);
    hWarm.host.discard(warmCall);
    hWarm.host.close();
    await hWarm.flushBackground();
    expect(hWarm.errors).toEqual([]);

    // 2. Follow-up turn continues from resp_prewarm_1 and strips auth headers
    const { services: turnServices } = await createResponsesTestServices({ repo, apiKey });
    const hTurn = createTestHost();
    const turnCall = hTurn.host.run(
      openaiResponsesWebSocket,
      {
        'http.headers': [['authorization', 'Bearer secret'], ['x-api-key', 'secret-key'], ['x-custom', 'keep']],
        'serve.startedAt': Date.now(),
        'ws.message': {
          type: 'response.create',
          model: 'gpt-ws',
          previous_response_id: 'resp_prewarm_1',
          input: 'real-turn',
        },
        'ws.responseId': 'resp_ws_turn_2',
      },
      { services: turnServices },
    );
    const turnRes = await turnCall;
    expect(turnRes.outcome.kind).toBe('stream');
    if (turnRes.outcome.kind !== 'stream') throw new Error('expected turn stream');
    const turnEvents = await readStreamResults(hTurn.host, turnRes.outcome.stream);
    expect(turnEvents.some(item => item.ok && item.value.type === 'response.completed')).toBe(true);
    expect(receivedHeaders.length).toBe(1);
    expect(getHeader(receivedHeaders[0]!, 'authorization')).toBeUndefined();
    expect(getHeader(receivedHeaders[0]!, 'x-api-key')).toBeUndefined();
    expect(getHeader(receivedHeaders[0]!, 'x-custom')).toBe('keep');
    hTurn.host.discard(turnCall);
    hTurn.host.close();
    await hTurn.flushBackground();
    expect(hTurn.errors).toEqual([]);

    // 3. Interrupt in-flight WebSocket turn with OpenAIResponsesInterruption
    const { services: intServices } = await createResponsesTestServices({ repo, apiKey });
    const hInt = createTestHost();
    const intCall = hInt.host.run(
      openaiResponsesWebSocket,
      {
        'http.headers': [],
        'serve.startedAt': Date.now(),
        'ws.message': {
          type: 'response.create',
          model: 'gpt-ws',
          input: [{ type: 'message', role: 'user', content: 'interrupt-me' }],
        },
        'ws.responseId': 'resp_ws_interrupt_1',
      },
      { services: intServices },
    );
    const intRes = await intCall;
    expect(intRes.outcome.kind).toBe('stream');
    if (intRes.outcome.kind !== 'stream') throw new Error('expected interruptible stream');

    const observedTypes: string[] = [];
    const cursor = hInt.host.read(intRes.outcome.stream);
    while (true) {
      const next = await cursor.next();
      if (next.done) break;
      expect(next.value.ok).toBe(true);
      if (next.value.ok) {
        observedTypes.push(next.value.value.type);
        if (next.value.value.type === 'response.output_item.added') {
          hInt.controller.abort(new OpenAIResponsesInterruption());
          unblockSlowTurn?.();
        }
      }
    }
    expect(observedTypes).toContain('response.output_item.interrupted');
    expect(observedTypes).toContain('response.incomplete');
    hInt.host.discard(intCall);
    hInt.host.close();
    await hInt.flushBackground();
    expect(hInt.errors).toEqual([]);
  });

  test('cross-protocol translation routes to anthropicMessages, openaiChatCompletions, and geminiGenerateContent while preserving JSON.rawJSON via klona/json', async () => {
    const parsedRaw = parseJSONWithRawNumbers('{"temperature":1.0}') as { readonly temperature: number };
    const codec = new AffinityCodec('22'.repeat(32));
    const rawPayload: CanonicalOpenAIResponsesPayload = {
      model: 'gpt-raw',
      input: [{ type: 'message', role: 'user', content: 'check raw' }],
      temperature: parsedRaw.temperature,
    };
    const analysis = await analyzeOpenAIResponsesAffinity(rawPayload, codec);
    const evaluation = analysis.evaluateCandidate({
      upstream: stubUpstreamSnapshot({ id: 'up_raw' }),
      model: stubUpstreamModelSnapshot({ id: 'gpt-raw', endpoints: { geminiGenerateContent: {} } }),
    });
    expect(evaluation.kind).toBe('accepted');
    if (evaluation.kind === 'accepted') {
      expect(JSON.stringify(evaluation.materialize())).toContain('"temperature":1.0');
    }

    const plugin = createMockUpstreamPlugin('custom', {
      anthropicMessages: createMockUpstreamPipeline('anthropicMessages', async ({ payload, scope }) => {
        const events = anthropicTextEvents(payload.model, 'from-anthropic', { id: 'msg_tr_1' });
        return {
          http: httpHead(200),
          outcome: { kind: 'stream', stream: streamFromItems(scope, events.map(value => ({ ok: true as const, value }))) },
        };
      }),
      openaiChatCompletions: createMockUpstreamPipeline('openaiChatCompletions', async ({ payload, scope }) => {
        const events: OpenAIChatCompletionsStreamEvent[] = [
          {
            id: 'chatcmpl_tr_1',
            object: 'chat.completion.chunk',
            created: 1_700_000_000,
            model: payload.model,
            choices: [{ index: 0, delta: { role: 'assistant', content: 'from-chat-completions' }, finish_reason: null }],
          },
          {
            id: 'chatcmpl_tr_1',
            object: 'chat.completion.chunk',
            created: 1_700_000_000,
            model: payload.model,
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
          },
        ];
        return {
          http: httpHead(200),
          outcome: { kind: 'stream', stream: streamFromItems(scope, events.map(value => ({ ok: true as const, value }))) },
        };
      }),
      geminiGenerateContent: createMockUpstreamPipeline('geminiGenerateContent', async ({ scope }) => {
        const events: GeminiGenerateContentStreamEvent[] = [
          {
            candidates: [{
              index: 0,
              content: { role: 'model', parts: [{ text: 'from-gemini' }] },
              finishReason: 'STOP',
            }],
            usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 5, totalTokenCount: 16 },
          },
        ];
        return {
          http: httpHead(200),
          outcome: { kind: 'stream', stream: streamFromItems(scope, events.map(value => ({ ok: true as const, value }))) },
        };
      }),
    });

    const { openaiResponsesHttp } = assembleResponsesPipelines({ plugins: [plugin] });
    const { repo, apiKey } = await createResponsesTestServices();
    await seedChatModel(repo, {
      upstreamId: 'up_tr_anth',
      modelId: 'model-anth',
      endpoints: { anthropicMessages: {} },
    });
    await seedChatModel(repo, {
      upstreamId: 'up_tr_cc',
      modelId: 'model-cc',
      endpoints: { openaiChatCompletions: {} },
    });
    await seedChatModel(repo, {
      upstreamId: 'up_tr_gem',
      modelId: 'model-gem',
      endpoints: { geminiGenerateContent: {} },
    });

    for (const [modelId, expectedText, expectedTarget] of [
      ['model-anth', 'from-anthropic', 'anthropicMessages'],
      ['model-cc', 'from-chat-completions', 'openaiChatCompletions'],
      ['model-gem', 'from-gemini', 'geminiGenerateContent'],
    ] as const) {
      const { services: runServices } = await createResponsesTestServices({ repo, apiKey });
      const harness = createTestHost();
      const call = harness.host.run(
        openaiResponsesHttp,
        {
          'http.url': 'https://gateway.local/v1/responses',
          'http.method': 'POST',
          'http.headers': [['content-type', 'application/json']],
          'http.body': jsonBytes({ model: modelId, input: 'hello', stream: false }),
          'serve.startedAt': Date.now(),
        },
        { services: runServices },
      );
      const res = await call;
      expect(res.http?.status).toBe(200);
      expect(res.candidate?.targetApi).toBe(expectedTarget);
      const parsed = JSON.parse(await readBodyText(harness.host, res.http?.body ?? null)) as OpenAIResponsesResultEx;
      const msg = parsed.output.find(item => item.type === 'message');
      expect(msg?.type === 'message' && msg.content[0]?.type === 'output_text' ? msg.content[0].text : '').toBe(expectedText);
      harness.host.discard(call);
      harness.host.close();
      await harness.flushBackground();
      expect(harness.errors).toEqual([]);
    }
  });

  test('preserves upstream status/headers/body verbatim and preserves response facts across through-stages via createResponseCanary', async () => {
    const upstreamBodyObj = { error: { message: 'opaque upstream 418', code: 'teapot' } };
    const plugin = createMockUpstreamPlugin('custom', {
      openaiResponses: createMockUpstreamPipeline('openaiResponses', async () => ({
        http: httpHead(418, [['x-opaque-upstream', 'canary-hdr-value']]),
        outcome: { kind: 'error', source: 'upstream', error: upstreamBodyObj },
      })),
    });

    const { openaiResponsesHttp } = assembleResponsesPipelines({ plugins: [plugin] });
    const { repo, services } = await createResponsesTestServices();
    await seedChatModel(repo, {
      upstreamId: 'up_canary',
      modelId: 'gpt-canary',
      endpoints: { openaiResponses: {} },
    });

    const hErr = createTestHost();
    const errCall = hErr.host.run(
      openaiResponsesHttp,
      {
        'http.url': 'https://gateway.local/v1/responses',
        'http.method': 'POST',
        'http.headers': [['content-type', 'application/json']],
        'http.body': jsonBytes({ model: 'gpt-canary', input: 'canary', stream: true }),
        'serve.startedAt': Date.now(),
      },
      { services },
    );
    const errRes = await errCall;
    expect(errRes.http?.status).toBe(418);
    expect(getHeader(errRes.http?.headers ?? [], 'x-opaque-upstream')).toBe('canary-hdr-value');
    expect(JSON.parse(await readBodyText(hErr.host, errRes.http?.body ?? null))).toEqual(upstreamBodyObj);
    hErr.host.discard(errCall);
    hErr.host.close();
    await hErr.flushBackground();
    expect(hErr.errors).toEqual([]);

    // Pipeline response-fact canary through openai-responses through-stages
    const base = chatFactsFor<'openaiResponses'>();
    const canary = createResponseCanary(base, 'openai-responses-stages');
    const ending = base.defineStage({
      name: 'canary.terminal',
      request: {
        needs: {
          upstream: required<UpstreamSnapshot>(),
          model: required<UpstreamModelSnapshot>(),
          payload: required<CanonicalOpenAIResponsesPayload>(),
        },
      },
      return: {
        provides: {
          http: required<ReturnType<typeof httpHead> | null>(),
          outcome: required<UpstreamOutcome<'openaiResponses'>>(),
        },
      },
      async execute(facts, scope) {
        const events = responsesTextEvents(facts.payload.model, 'canary ok');
        return {
          http: httpHead(200),
          outcome: { kind: 'stream', stream: streamFromItems(scope, events.map(value => ({ ok: true as const, value }))) },
        };
      },
    });
    const entry = asEntry(canary.space.compose('test.openai-responses-canary', {
      entry: {
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        aliasRules: optional<AliasRules>(),
        delivery: required<ChatDelivery>(),
        payload: required<CanonicalOpenAIResponsesPayload>(),
      },
      exit: {
        http: required<ReturnType<typeof httpHead> | null>(),
      },
      stages: [
        canary.assert,
        encodeOpenAIResponses,
        openAIResponsesHttpClientOutput,
        serializeOpenAIResponsesItems,
        openaiResponsesAffinityOutput,
        applyOpenAIResponsesCollaboration,
        normalizeOpenAIResponsesExclusiveCachedTokens,
        canary.inject,
      ],
      ending,
    }));

    const hCanary = createTestHost();
    const canaryCall = hCanary.host.run(
      entry,
      {
        upstream: stubUpstreamSnapshot({ id: 'up_canary' }),
        model: stubUpstreamModelSnapshot({
          id: 'gpt-canary',
          endpoints: { openaiResponses: {} },
          enabledFlags: ['serialize-stream-items', 'openai-responses-collaboration-shim', 'usage-exclusive-cached-tokens'],
        }),
        delivery: { stream: false, createdAt: Math.floor(Date.now() / 1000) },
        payload: {
          model: 'gpt-canary',
          input: [{ type: 'message', role: 'user', content: 'hi' }],
          tools: [{
            type: 'namespace',
            name: 'collaboration',
            description: 'collab',
            tools: [{ type: 'function', name: 'send_message', description: 'send', parameters: {} }],
          }],
        },
      },
      { services },
    );
    const canaryRes = await canaryCall;
    expect(canaryRes.http?.status).toBe(200);
    hCanary.host.discard(canaryCall);
    hCanary.host.close();
    await hCanary.flushBackground();
    expect(hCanary.errors).toEqual([]);

    // Canary preservation for WebSocket stages (encodeOpenAIResponsesWebSocket, openAIResponsesWebSocketClientOutput)
    const wsCanary = createResponseCanary(openaiResponsesFacts, 'openai-responses-ws-stages');
    const wsTerminal = openaiResponsesFacts.defineStage({
      name: 'ws-canary.terminal',
      request: {
        needs: {
          payload: required<CanonicalOpenAIResponsesPayload>(),
        },
      },
      return: {
        provides: {
          http: required<ReturnType<typeof httpHead> | null>(),
          outcome: required<UpstreamOutcome<'openaiResponses'>>(),
        },
      },
      async execute(facts, scope) {
        const events = responsesTextEvents(facts.payload.model, 'ws canary ok', { itemId: 'msg_ws_canary' });
        return {
          http: httpHead(200),
          outcome: { kind: 'stream', stream: streamFromItems(scope, events.map(value => ({ ok: true as const, value }))) },
        };
      },
    });
    const wsCanaryEntry = asEntry(wsCanary.space.compose('test.ws-canary', {
      entry: {
        delivery: required<ChatDelivery>(),
        payload: required<CanonicalOpenAIResponsesPayload>(),
        'ws.responseId': required<string>(),
      },
      exit: {
        http: required<ReturnType<typeof httpHead> | null>(),
        outcome: required<UpstreamOutcome<'openaiResponses'>>(),
      },
      stages: [
        wsCanary.assert,
        encodeOpenAIResponsesWebSocket,
        openAIResponsesWebSocketClientOutput,
        wsCanary.inject,
      ],
      ending: wsTerminal,
    }));
    const { services: wsServices } = await createResponsesTestServices({ repo, apiKey: services.auth.apiKey });
    const hWsCanary = createTestHost();
    const wsCall = hWsCanary.host.run(
      wsCanaryEntry,
      {
        delivery: { stream: true, createdAt: Math.floor(Date.now() / 1000) },
        payload: { model: 'gpt-canary', input: [{ type: 'message', role: 'user', content: 'hi' }] },
        'ws.responseId': 'resp_ws_canary_1',
      },
      { services: wsServices },
    );
    const wsRes = await wsCall;
    expect(wsRes.outcome.kind).toBe('stream');
    if (wsRes.outcome.kind === 'stream') {
      await readStreamResults(hWsCanary.host, wsRes.outcome.stream);
    }
    hWsCanary.host.discard(wsCall);
    hWsCanary.host.close();
    await hWsCanary.flushBackground();
    expect(hWsCanary.errors).toEqual([]);

    // Canary preservation for compactOpenAIResponsesHistory and routeOpenAIResponses
    const bodyCanary = createResponseCanary(base, 'openai-responses-body-route');
    const nativeTarget = bodyCanary.space.compose('test.native-canary-target', {
      entry: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        aliasRules: optional<AliasRules>(),
        payload: required<CanonicalOpenAIResponsesPayload>(),
      },
      exit: {
        http: required<ReturnType<typeof httpHead> | null>(),
        outcome: required<UpstreamOutcome<'openaiResponses'>>(),
        usage: required<Deferred<UsageObservation>>(),
        [bodyCanary.key]: required<symbol>(),
      },
      stages: [bodyCanary.inject],
      ending: base.defineStage({
        name: 'body-canary.native-terminal',
        request: {
          needs: {
            'http.headers': required<HttpHeaders>(),
            upstream: required<UpstreamSnapshot>(),
            model: required<UpstreamModelSnapshot>(),
            aliasRules: optional<AliasRules>(),
            payload: required<CanonicalOpenAIResponsesPayload>(),
          },
        },
        return: {
          provides: {
            http: required<ReturnType<typeof httpHead> | null>(),
            outcome: required<UpstreamOutcome<'openaiResponses'>>(),
            usage: required<Deferred<UsageObservation>>(),
          },
        },
        async execute(facts, scope) {
          const events = responsesTextEvents(facts.payload.model, 'compacted body canary', { itemId: 'msg_body_canary' });
          return {
            http: httpHead(200),
            outcome: { kind: 'stream', stream: streamFromItems(scope, events.map(value => ({ ok: true as const, value }))) },
            usage: scope.createDeferred<UsageObservation>(async () => ({ kind: 'observed', usage: [] })),
          };
        },
      }),
    });
    const unusedTarget = <Op extends Exclude<ChatTargetApi, 'openaiResponses'>>(op: Op) => {
      const targetSpace = chatFactsFor<Op>();
      return targetSpace.compose(`test.unused.${op}`, {
        entry: chatBodyEntrySlots<Op>(),
        exit: chatBodyExitSlots<Op>(),
        stages: [],
        ending: targetSpace.defineStage({
          name: `test.unused.${op}.end`,
          request: { needs: chatBodyEntrySlots<Op>() },
          return: { provides: chatBodyExitSlots<Op>() },
          async execute() {
            return { http: httpHead(501), outcome: { kind: 'error', source: 'local', error: {} } };
          },
        }),
      });
    };
    const bodyCanaryEntry = asEntry(bodyCanary.space.compose('test.body-route-canary', {
      entry: chatBodyEntrySlots<'openaiResponses'>(),
      exit: {
        ...chatBodyExitSlots<'openaiResponses'>(),
        [bodyCanary.key]: optional<symbol>(),
      },
      stages: [compactOpenAIResponsesHistory],
      ending: routeOpenAIResponses,
      targets: {
        native: nativeTarget,
        anthropicMessages: unusedTarget('anthropicMessages'),
        openaiChatCompletions: unusedTarget('openaiChatCompletions'),
        geminiGenerateContent: unusedTarget('geminiGenerateContent'),
      },
    }));
    const hBodyCanary = createTestHost();
    const bodyCall = hBodyCanary.host.run(
      bodyCanaryEntry,
      {
        'http.headers': [],
        upstream: stubUpstreamSnapshot({ id: 'up_canary' }),
        model: stubUpstreamModelSnapshot({
          id: 'gpt-canary',
          endpoints: { openaiResponses: {} },
          enabledFlags: ['openai-responses-compact-shim'],
        }),
        target: 'openaiResponses',
        payload: {
          model: 'gpt-canary',
          input: [
            { type: 'message', role: 'user', content: 'summarize this' },
            { type: 'compaction_trigger' },
          ],
        },
      },
      { services },
    );
    const bodyRes = await bodyCall;
    assertResponseCanary(bodyRes, bodyCanary.token);
    if (bodyRes.outcome.kind === 'stream') {
      await readStreamResults(hBodyCanary.host, bodyRes.outcome.stream);
    }
    hBodyCanary.host.discard(bodyCall);
    hBodyCanary.host.close();
    await hBodyCanary.flushBackground();
    expect(hBodyCanary.errors).toEqual([]);
  });

  test('standalone tool output lowering preserves frozen mixed input parts without mutating caller objects', () => {
    const frozenTextPart = Object.freeze({ type: 'input_text' as const, text: 'after image' });
    const frozenParts = Object.freeze([
      Object.freeze({ type: 'input_image' as const, image_url: 'https://example.test/a.png', detail: 'auto' as const }),
      frozenTextPart,
    ]);
    const frozenInput: CanonicalOpenAIResponsesInputItem[] = [
      Object.freeze({
        type: 'function_call_output' as const,
        call_id: undefined as unknown as string,
        name: 'ctx',
        output: frozenParts as unknown as Array<{ type: 'input_text'; text: string }>,
      }),
    ];
    const lowered = lowerOpenAIResponsesStandaloneOutputInput(frozenInput);
    expect('input' in lowered).toBe(true);
    if ('input' in lowered) {
      expect(frozenTextPart.text).toBe('after image');
      const msg = lowered.input[0];
      expect(msg?.type === 'message' && Array.isArray(msg.content) ? msg.content.at(-1) : null)
        .toEqual({ type: 'input_text', text: 'after image</external_ctx>' });
    }
  });

  test('sub-request services share localWebSearch while isolating dump, and standalone response.failed returns HTTP 200 JSON', async () => {
    const dumpStubs = installDumpStubs(initDumpStore, initDumpBroker);
    const dumpWrites: Promise<unknown>[] = [];
    const apiKey = buildTestApiKey({ id: 'key_standalone_failed', dumpRetentionSeconds: 3600 });
    const dump = new DumpAccumulator(
      apiKey,
      { method: 'POST', path: '/v1/responses', headers: [], bodyByteLength: 0, streamError: null },
      new Uint8Array(),
      Date.now(),
      work => { dumpWrites.push(work); },
      false,
    );
    const { repo, services } = await createResponsesTestServices({ apiKey, dump });
    const subServices = services.createSubRequestServices();
    expect(subServices.localWebSearch).toBe(services.localWebSearch);
    expect(subServices.dump).toBeUndefined();

    const standaloneFailedResponse = responsesEnvelope('gpt-fail', [], {
      id: 'resp_failed_standalone',
      status: 'failed',
      error: { code: 'server_error', message: 'standalone failure' },
    });
    const failedPlugin = createMockUpstreamPlugin('custom', {
      openaiResponses: createMockUpstreamPipeline('openaiResponses', async ({ scope }) => ({
        http: httpHead(200),
        outcome: {
          kind: 'stream',
          stream: streamFromItems<OpenAIResponsesStreamEventEx>(scope, [
            {
              ok: false,
              error: {
                kind: 'protocol',
                cause: new Error('standalone failure'),
                event: { failed: { type: 'response.failed', response: standaloneFailedResponse } },
              },
            },
          ]),
        },
      })),
    });
    const { openaiResponsesHttp } = assembleResponsesPipelines({ plugins: [failedPlugin] });
    await seedChatModel(repo, {
      upstreamId: 'up_fail',
      modelId: 'gpt-fail',
      endpoints: { openaiResponses: {} },
    });
    const hFail = createTestHost();
    const failCall = hFail.host.run(
      openaiResponsesHttp,
      {
        'http.url': 'https://gateway.local/v1/responses',
        'http.method': 'POST',
        'http.headers': [['content-type', 'application/json']],
        'http.body': jsonBytes({ model: 'gpt-fail', input: 'fail standalone', stream: false }),
        'serve.startedAt': Date.now(),
      },
      { services },
    );
    const failRes = await failCall;
    expect(failRes.http?.status).toBe(200);
    expect(getHeader(failRes.http?.headers ?? [], OPENAI_RESPONSES_REASONING_INCLUDED_HEADER))
      .toBe(OPENAI_RESPONSES_REASONING_INCLUDED_VALUE);
    const failBody = JSON.parse(await readBodyText(hFail.host, failRes.http?.body ?? null)) as OpenAIResponsesResultEx;
    expect(failBody.status).toBe('failed');
    expect(failBody.error?.message).toBe('standalone failure');
    dump.finalize(200, []);
    await Promise.all(dumpWrites);
    expect(dumpStubs.stored[0]?.record.meta.error).not.toBeNull();
    hFail.host.discard(failCall);
    hFail.host.close();
    await hFail.flushBackground();
    expect(hFail.errors).toEqual([]);
  });

  test('WebSocket auto-mints ws.responseId, handles wrapped interruption causes, preserves terminal events before trailing errors, and enforces terminal delivery', async () => {
    const dumpStubs = installDumpStubs(initDumpStore, initDumpBroker);
    const apiKey = buildTestApiKey({ id: 'key_ws_contract', dumpRetentionSeconds: 3600 });
    const { repo } = await createResponsesTestServices({ apiKey });
    const wsEventsMode: Array<'wrapped-interrupt' | 'terminal-then-err' | 'missing-terminal' | 'inband-error'> = [
      'wrapped-interrupt',
      'terminal-then-err',
      'missing-terminal',
      'inband-error',
    ];
    let unblockInterrupt: (() => void) | undefined;
    const wsPlugin = createMockUpstreamPlugin('custom', {
      openaiResponses: createMockUpstreamPipeline('openaiResponses', async ({ payload, scope }) => {
        const first = payload.input[0];
        const mode = first?.type === 'message' && typeof first.content === 'string' ? first.content : '';
        if (mode === 'wrapped-interrupt') {
          const base = responsesEnvelope(payload.model, [], { id: 'resp_wrap_int', status: 'in_progress' });
          const stream = scope.createStream<OpenAIResponsesStreamEventEx, { kind: 'abort'; cause: unknown }>(async function* (producer) {
            yield { ok: true, value: { type: 'response.created', response: base, sequence_number: 0 } };
            yield {
              ok: true,
              value: {
                type: 'response.output_item.added',
                output_index: 0,
                item: { type: 'message', id: 'msg_wrap_int', role: 'assistant', status: 'in_progress', content: [] },
                sequence_number: 1,
              },
            };
            await new Promise<void>(resolve => {
              unblockInterrupt = resolve;
              if (producer.signal.aborted) resolve();
              else producer.signal.addEventListener('abort', () => resolve(), { once: true });
            });
            yield { ok: false, error: { kind: 'abort', cause: producer.signal.reason } };
          });
          return { http: httpHead(200), outcome: { kind: 'stream', stream } };
        }
        if (mode === 'terminal-then-err') {
          const events = responsesTextEvents(payload.model, 'already done', { itemId: 'msg_term_err' });
          return {
            http: httpHead(200),
            outcome: {
              kind: 'stream',
              stream: streamFromItems<OpenAIResponsesStreamEventEx>(scope, [
                ...events.map(value => ({ ok: true as const, value })),
                { ok: false, error: { kind: 'protocol', cause: new Error('trailing reset after terminal') } },
              ]),
            },
          };
        }
        if (mode === 'inband-error') {
          const base = responsesEnvelope(payload.model, [], { id: 'resp_ws_inband', status: 'in_progress' });
          return {
            http: httpHead(200),
            outcome: {
              kind: 'stream',
              stream: streamFromItems<OpenAIResponsesStreamEventEx>(scope, [
                { ok: true, value: { type: 'response.created', response: base, sequence_number: 0 } },
                { ok: true, value: { type: 'error', code: 'server_error', message: 'ws in-band err', sequence_number: 1 } },
              ]),
            },
          };
        }
        const base = responsesEnvelope(payload.model, [], { id: 'resp_ws_noterm', status: 'in_progress' });
        return {
          http: httpHead(200),
          outcome: {
            kind: 'stream',
            stream: streamFromItems<OpenAIResponsesStreamEventEx>(scope, [
              { ok: true, value: { type: 'response.created', response: base, sequence_number: 0 } },
            ]),
          },
        };
      }),
    });
    const { openaiResponsesWebSocket } = assembleResponsesPipelines({ plugins: [wsPlugin] });
    await seedChatModel(repo, {
      upstreamId: 'up_ws_contract',
      modelId: 'gpt-ws-contract',
      endpoints: { openaiResponses: {} },
    });

    for (const mode of wsEventsMode) {
      const modeWrites: Promise<unknown>[] = [];
      const modeDump = new DumpAccumulator(
        apiKey,
        { method: 'WS', path: '/v1/responses', headers: [], bodyByteLength: 0, streamError: null },
        new Uint8Array(),
        Date.now(),
        work => { modeWrites.push(work); },
        true,
      );
      const { services: modeServices } = await createResponsesTestServices({ repo, apiKey, dump: modeDump });
      const hMode = createTestHost();
      const modeCall = hMode.host.run(
        openaiResponsesWebSocket,
        {
          'http.headers': [],
          'serve.startedAt': Date.now(),
          'ws.message': {
            type: 'response.create',
            model: 'gpt-ws-contract',
            input: [{ type: 'message', role: 'user', content: mode }],
          },
        },
        { services: modeServices },
      );
      const modeRes = await modeCall;
      expect(modeRes.outcome.kind).toBe('stream');
      if (modeRes.outcome.kind !== 'stream') throw new Error('expected stream');

      const seen: Array<{ ok: true; type: string; id?: string } | { ok: false; message: string }> = [];
      for await (const item of hMode.host.read(modeRes.outcome.stream)) {
        if (item.ok) {
          seen.push({
            ok: true,
            type: item.value.type,
            ...('response' in item.value ? { id: item.value.response.id } : {}),
          });
          if (mode === 'wrapped-interrupt' && item.value.type === 'response.output_item.added') {
            hMode.controller.abort(new Error('wrapped', { cause: new OpenAIResponsesInterruption() }));
            unblockInterrupt?.();
          }
        } else {
          seen.push({ ok: false, message: item.error.cause instanceof Error ? item.error.cause.message : String(item.error.cause) });
          break;
        }
      }

      const mintedId = seen.find(entry => entry.ok && entry.id !== undefined);
      expect(mintedId?.ok && mintedId.id?.startsWith('resp_')).toBe(true);
      if (mode === 'wrapped-interrupt') {
        expect(seen.some(entry => entry.ok && entry.type === 'response.output_item.interrupted')).toBe(true);
        expect(seen.some(entry => entry.ok && entry.type === 'response.incomplete')).toBe(true);
      } else if (mode === 'terminal-then-err') {
        expect(seen.some(entry => entry.ok && entry.type === 'response.completed')).toBe(true);
        expect(seen.some(entry => !entry.ok)).toBe(false);
      } else if (mode === 'missing-terminal') {
        expect(seen.some(entry => !entry.ok && entry.message === OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE)).toBe(true);
        modeDump.finalize(200, []);
        await Promise.all(modeWrites);
        expect(dumpStubs.stored.at(-1)?.record.meta.error).not.toBeNull();
      } else if (mode === 'inband-error') {
        modeDump.finalize(200, []);
        await Promise.all(modeWrites);
        expect(dumpStubs.stored.at(-1)?.record.meta.error).not.toBeNull();
      }
      hMode.host.discard(modeCall);
      hMode.host.close();
      await hMode.flushBackground();
      expect(hMode.errors).toEqual([]);
    }
  });

  test('serializeOpenAIResponsesItems stops immediately on in-band error and preserves non-failure protocol errors', async () => {
    const serSpace = chatFactsFor<'openaiResponses'>();
    for (const serMode of ['inband-error', 'raw-protocol-err'] as const) {
      const { services } = await createResponsesTestServices();
      const serEntry = asEntry(serSpace.compose(`test.serialize.${serMode}`, {
        entry: { model: required<UpstreamModelSnapshot>() },
        exit: { outcome: required<UpstreamOutcome<'openaiResponses'>>() },
        stages: [serializeOpenAIResponsesItems],
        ending: serSpace.defineStage({
          name: `test.serialize.${serMode}.end`,
          request: { needs: { model: required<UpstreamModelSnapshot>() } },
          return: { provides: { outcome: required<UpstreamOutcome<'openaiResponses'>>() } },
          async execute(_facts, scope) {
            if (serMode === 'inband-error') {
              return {
                outcome: {
                  kind: 'stream',
                  stream: streamFromItems<OpenAIResponsesStreamEventEx>(scope, [
                    {
                      ok: true,
                      value: {
                        type: 'response.output_item.added',
                        output_index: 0,
                        item: { type: 'message', id: 'm0', role: 'assistant', status: 'in_progress', content: [] },
                      },
                    },
                    {
                      ok: true,
                      value: {
                        type: 'response.output_item.added',
                        output_index: 1,
                        item: { type: 'message', id: 'm1', role: 'assistant', status: 'in_progress', content: [] },
                      },
                    },
                    { ok: true, value: { type: 'error', code: 'server_error', message: 'mid-interleave error' } },
                    {
                      ok: true,
                      value: {
                        type: 'response.output_item.done',
                        output_index: 0,
                        item: { type: 'message', id: 'm0', role: 'assistant', status: 'completed', content: [] },
                      },
                    },
                  ]),
                },
              };
            }
            const rawErr: ProtocolStreamError = { kind: 'protocol', cause: new Error('decode failed') };
            return {
              outcome: {
                kind: 'stream',
                stream: streamFromItems<OpenAIResponsesStreamEventEx>(scope, [{ ok: false, error: rawErr }]),
              },
            };
          },
        }),
      }));
      const hSer = createTestHost();
      const serCall = hSer.host.run(
        serEntry,
        { model: stubUpstreamModelSnapshot({ id: 'gpt-ser', enabledFlags: ['serialize-stream-items'] }) },
        { services },
      );
      const serRes = await serCall;
      expect(serRes.outcome.kind).toBe('stream');
      if (serRes.outcome.kind !== 'stream') throw new Error('expected stream');
      const items = await readStreamResults(hSer.host, serRes.outcome.stream);
      if (serMode === 'inband-error') {
        expect(items.map(i => (i.ok ? i.value.type : 'err'))).toEqual(['response.output_item.added', 'error']);
      } else {
        expect(items).toHaveLength(1);
        expect(items[0]?.ok).toBe(false);
        if (items[0] && !items[0].ok && items[0].error.kind === 'protocol') {
          expect(items[0].error.event).toBeUndefined();
        }
      }
      hSer.host.discard(serCall);
      hSer.host.close();
      await hSer.flushBackground();
      expect(hSer.errors).toEqual([]);
    }
  });

  test('SSE framing, collaboration projection, and stream error guards reject malformed inputs cleanly', () => {
    const sseEnc = openAIResponsesSseFrames();
    const badEvent = { type: 'bad\r\nevent' } as unknown as OpenAIResponsesStreamEventEx;
    expect(() => sseEnc.event(badEvent)).toThrow('SSE event name cannot contain CR or LF');
    const firstValid = sseEnc.event({
      type: 'response.created',
      response: responsesEnvelope('gpt-seq', [], { id: 'resp_seq', status: 'in_progress' }),
    });
    const firstFrame = firstValid !== null && !Array.isArray(firstValid) && 'frame' in firstValid
      ? firstValid.frame
      : undefined;
    expect(firstFrame?.type === 'event'
      ? (firstFrame.event as OpenAIResponsesStreamEventEx).sequence_number
      : -1).toBe(0);

    const collab = projectOpenAIResponsesCollaboration({
      model: 'gpt-collab',
      input: [{ type: 'message', role: 'user', content: 'hi' }],
      tools: [{
        type: 'namespace',
        name: 'collaboration',
        description: 'collab',
        tools: [{ type: 'function', name: 'send_message', description: 'send', parameters: {} }],
      }],
    });
    expect(collab).toBeDefined();
    const nullToolsResponse = {
      ...responsesEnvelope('gpt-collab', [], { id: 'resp_null_tools', status: 'completed' }),
      tools: null,
    } as unknown as OpenAIResponsesResultEx;
    const restoredEvent = collab!.restoreEvent({ type: 'response.completed', response: nullToolsResponse });
    expect(restoredEvent.type === 'response.completed' ? restoredEvent.response.tools : 'wrong').toBeNull();

    expect(openAIResponsesFailureEvents({
      kind: 'protocol',
      cause: new Error('malformed'),
      event: { type: 'error', notification: { type: 'error', message: 'spoofed' } },
    })).toEqual({});
    expect(openAIResponsesFailureEvents({
      kind: 'protocol',
      cause: new Error('no message'),
      event: { notification: { type: 'error', code: 'server_error' } },
    })).toEqual({});
  });

  test('compaction tracker propagates usage panics across merged and flushed turns and preserves standalone response.failed', async () => {
    const compSpace = defineFacts<
      { mode: 'usage-reject' | 'flush-reject' | 'standalone-failed'; turnIndex: number },
      { http: ReturnType<typeof httpHead> | null; outcome: UpstreamOutcome<'openaiResponses'>; result: string; usage: Deferred<UsageObservation> },
      GatewayServices
    >();
    const compEntry = asEntry(compSpace.compose('test.compaction-tracker', {
      entry: { mode: required<'usage-reject' | 'flush-reject' | 'standalone-failed'>() },
      exit: {
        result: required<string>(),
        usage: optional<Deferred<UsageObservation>>(),
      },
      stages: [
        compSpace.defineStage({
          name: 'test.compaction-tracker.driver',
          through: {
            request: {
              needs: { mode: required<'usage-reject' | 'flush-reject' | 'standalone-failed'>() },
              provides: { turnIndex: required<number>() },
              consumes: [],
            },
            response: {
              needs: {
                http: required<ReturnType<typeof httpHead> | null>(),
                outcome: required<UpstreamOutcome<'openaiResponses'>>(),
                usage: optional<Deferred<UsageObservation>>(),
              },
              provides: {
                result: required<string>(),
                usage: optional<Deferred<UsageObservation>>(),
              },
              consumes: ['http', 'outcome'],
            },
          },
          return: {
            provides: {
              result: required<string>(),
              usage: optional<Deferred<UsageObservation>>(),
            },
          },
          async execute(facts, scope) {
            if (facts.mode === 'standalone-failed') {
              const call = scope.next({ ...facts, turnIndex: 1 });
              const answer = await call;
              const turn = await collectOpenAIResponsesCompactionTurn(call, answer, scope);
              return { result: turn.outcome.kind === 'result' ? turn.outcome.result.status ?? '' : 'err' };
            }
            const tracker = createCompactionTurnTracker(scope);
            let callIdx = 0;
            const generate = async () => {
              callIdx += 1;
              const call = scope.next({ ...facts, turnIndex: callIdx });
              const answer = await call;
              return await collectOpenAIResponsesCompactionTurn(call, answer, scope);
            };
            const sim = await simulateOpenAIResponsesCompaction(
              { model: 'gpt-c', input: [{ type: 'message', role: 'user', content: 'hi' }] },
              generate,
              tracker,
              () => {},
            );
            return {
              result: sim.turn.outcome.kind,
              ...(sim.usage === undefined ? {} : { usage: sim.usage }),
            };
          },
        }),
      ],
      ending: compSpace.defineStage({
        name: 'test.compaction-tracker.end',
        request: {
          needs: {
            mode: required<'usage-reject' | 'flush-reject' | 'standalone-failed'>(),
            turnIndex: required<number>(),
          },
        },
        return: {
          provides: {
            http: required<ReturnType<typeof httpHead> | null>(),
            outcome: required<UpstreamOutcome<'openaiResponses'>>(),
            usage: optional<Deferred<UsageObservation>>(),
          },
        },
        async execute(facts, scope) {
          if (facts.mode === 'standalone-failed') {
            const failedRes = responsesEnvelope('gpt-c', [], {
              id: 'resp_c_fail',
              status: 'failed',
              error: { code: 'server_error', message: 'compact standalone fail' },
            });
            const stream = streamFromItems<OpenAIResponsesStreamEventEx>(scope, [
              {
                ok: false,
                error: {
                  kind: 'protocol',
                  cause: new Error('compact standalone fail'),
                  event: { failed: { type: 'response.failed', response: failedRes } },
                },
              },
            ]);
            return { http: httpHead(200), outcome: { kind: 'stream', stream } };
          }
          if (facts.turnIndex === 1) {
            const emptyRes = responsesEnvelope('gpt-c', [], { id: 'resp_c_1', status: 'completed' });
            const stream = streamFromItems<OpenAIResponsesStreamEventEx>(scope, [
              { ok: true, value: { type: 'response.completed', response: emptyRes, sequence_number: 0 } },
            ]);
            return {
              http: httpHead(200),
              outcome: { kind: 'stream', stream },
              usage: scope.createDeferred<UsageObservation>(async () => {
                throw new Error(`turn-1-usage-panic:${facts.mode}`);
              }),
            };
          }
          const secondRes = responsesEnvelope(
            'gpt-c',
            facts.mode === 'flush-reject'
              ? []
              : [{
                  type: 'message',
                  id: 'm_c_2',
                  role: 'assistant',
                  status: 'completed',
                  content: [{ type: 'output_text', text: 'summary', annotations: [] }],
                }],
            { id: 'resp_c_2', status: 'completed' },
          );
          const stream = streamFromItems<OpenAIResponsesStreamEventEx>(scope, [
            { ok: true, value: { type: 'response.completed', response: secondRes, sequence_number: 0 } },
          ]);
          return {
            http: httpHead(200),
            outcome: { kind: 'stream', stream },
            usage: scope.createDeferred<UsageObservation>(async () => ({ kind: 'observed', usage: [] })),
          };
        },
      }),
    }));

    {
      const { services } = await createResponsesTestServices();
      const h = createTestHost();
      const call = h.host.run(compEntry, { mode: 'standalone-failed' }, { services });
      const res = await call;
      expect(res.result).toBe('failed');
      h.host.discard(call);
      h.host.close();
      await h.flushBackground();
      expect(h.errors).toEqual([]);
    }
    {
      const { services } = await createResponsesTestServices();
      const h = createTestHost();
      const call = h.host.run(compEntry, { mode: 'usage-reject' }, { services });
      const res = await call;
      expect(res.usage).toBeDefined();
      await expect(h.host.read(res.usage!)).rejects.toThrow('turn-1-usage-panic:usage-reject');
      h.host.discard(call);
      h.host.close();
      await h.flushBackground();
      expect(h.errors).toEqual([]);
    }
    {
      const { services } = await createResponsesTestServices();
      const h = createTestHost();
      const call = h.host.run(compEntry, { mode: 'flush-reject' }, { services });
      await expect(call).rejects.toThrow('closed no assistant text');
      h.host.discard(call);
      h.host.close();
      await h.flushBackground();
      expect(h.errors.some(err => err instanceof Error && err.message === 'turn-1-usage-panic:flush-reject')).toBe(true);
    }
  });
});
