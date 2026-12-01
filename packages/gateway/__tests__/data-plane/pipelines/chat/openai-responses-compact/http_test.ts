import { describe, expect, test } from 'vitest';

import {
  chatBodyEntrySlots,
  chatBodyExitSlots,
  chatFactsFor,
  type ChatDelivery,
} from '../../../../../src/data-plane/pipelines/chat/common/facts.ts';
import {
  openaiResponsesCompactSpace,
  type CompactAttemptTarget,
} from '../../../../../src/data-plane/pipelines/chat/openai-responses-compact/lib/facts.ts';
import { wrapOpenAIResponsesCompactAffinity } from '../../../../../src/data-plane/pipelines/chat/openai-responses-compact/stages/affinity-output.ts';
import { applyOpenAIResponsesCompactCollaboration } from '../../../../../src/data-plane/pipelines/chat/openai-responses-compact/stages/apply-collaboration.ts';
import { openAIResponsesCompactClientOutput } from '../../../../../src/data-plane/pipelines/chat/openai-responses-compact/stages/client-output.ts';
import { encodeOpenAIResponsesCompact } from '../../../../../src/data-plane/pipelines/chat/openai-responses-compact/stages/encode.ts';
import { failoverOpenAIResponsesCompact } from '../../../../../src/data-plane/pipelines/chat/openai-responses-compact/stages/failover.ts';
import { normalizeOpenAIResponsesCompactUsage } from '../../../../../src/data-plane/pipelines/chat/openai-responses-compact/stages/normalize-usage.ts';
import { createRouteOpenAIResponsesCompactStage } from '../../../../../src/data-plane/pipelines/chat/openai-responses-compact/stages/route.ts';
import type { SelectedCandidate, UsageObservation } from '../../../../../src/data-plane/pipelines/common/facts.ts';
import { DumpAccumulator } from '../../../../../src/dump/accumulator.ts';
import { initDumpBroker, initDumpStore } from '../../../../../src/dump/registry.ts';
import { recordSelectedDumpMetadata, tokenUsageFromObservation } from '../../../../../src/dump/selected-usage.ts';
import { installDumpStubs } from '../../../../dump/test-fixtures.ts';
import { buildTestApiKey, createTestHost, httpHead } from '../../common/helpers.ts';
import {
  createMockUpstreamPipeline,
  createMockUpstreamPlugin,
  jsonBytes,
  readBodyText,
  seedChatModel,
  streamFromItems,
  usageMetric,
} from '../common/helpers.ts';
import {
  assembleResponsesPipelines,
  createMockOperationPipeline,
  createResponsesTestServices,
  responsesTextEvents,
} from '../openai-responses/helpers.ts';
import { getHeader, type HttpHeaders } from '@floway-dev/http';
import { asEntry, optional, required, type Deferred } from '@floway-dev/pipeline';
import type { AliasRules } from '@floway-dev/protocols/common';
import type { GeminiGenerateContentStreamEvent } from '@floway-dev/protocols/gemini-generate-content';
import type {
  CanonicalOpenAIResponsesCompactPayload,
  OpenAIResponsesCompactionResultEx,
  OpenAIResponsesResultEx,
} from '@floway-dev/protocols/openai-responses';
import { assertResponseCanary, createResponseCanary, stubUpstreamModelSnapshot, stubUpstreamSnapshot } from '@floway-dev/test-utils';
import type { ChatTargetApi, UpstreamModelSnapshot, UpstreamOutcome, UpstreamSnapshot } from '@floway-dev/upstream';

describe('openaiResponsesCompact HTTP pipeline', () => {
  test('native /v1/responses/compact and /backend-api/codex/responses/compact normalize exclusive cached tokens before metering and support stateful persistence', async () => {
    const seenModels: string[] = [];
    const plugin = createMockUpstreamPlugin('custom', {
      openaiResponses: createMockUpstreamPipeline('openaiResponses', async ({ payload, scope }) => {
        const events = responsesTextEvents(payload.model, 'initial turn');
        return {
          http: httpHead(200),
          outcome: { kind: 'stream', stream: streamFromItems(scope, events.map(value => ({ ok: true as const, value }))) },
        };
      }),
      openaiResponsesCompact: createMockOperationPipeline('openaiResponsesCompact', async ({ payload }) => {
        seenModels.push(payload.model);
        return {
          http: httpHead(200),
          outcome: {
            kind: 'result',
            result: {
              id: `cmp_up_${seenModels.length}`,
              object: 'response.compaction',
              created_at: 1_700_000_000,
              output: [
                { type: 'compaction', id: `cmp_item_${seenModels.length}`, encrypted_content: 'opaque-native-blob' },
              ],
              usage: {
                input_tokens: 200,
                output_tokens: 40,
                total_tokens: 290,
                input_tokens_details: { cached_tokens: 50 },
              },
            },
          },
        };
      }),
    });

    const { openaiResponsesHttp, openaiResponsesCompactHttp } = assembleResponsesPipelines({ plugins: [plugin] });
    const { repo, apiKey, services } = await createResponsesTestServices();
    await seedChatModel(repo, {
      upstreamId: 'up_cmp',
      modelId: 'gpt-cmp',
      endpoints: { openaiResponses: {} },
      enabledFlags: ['usage-exclusive-cached-tokens'],
    });

    // Seed a stored response first so compact can hydrate previous_response_id
    const hSeed = createTestHost();
    const seedCall = hSeed.host.run(
      openaiResponsesHttp,
      {
        'http.url': 'https://gateway.local/v1/responses',
        'http.method': 'POST',
        'http.headers': [['content-type', 'application/json']],
        'http.body': jsonBytes({ model: 'gpt-cmp', input: 'seed turn', stream: false }),
        'serve.startedAt': Date.now(),
      },
      { services },
    );
    const seedRes = await seedCall;
    const seeded = JSON.parse(await readBodyText(hSeed.host, seedRes.http?.body ?? null)) as OpenAIResponsesResultEx;
    hSeed.host.discard(seedCall);
    hSeed.host.close();
    await hSeed.flushBackground();
    expect(hSeed.errors).toEqual([]);

    for (const url of [
      'https://gateway.local/v1/responses/compact',
      'https://gateway.local/backend-api/codex/responses/compact',
    ]) {
      const { services: compactServices } = await createResponsesTestServices({ repo, apiKey });
      const harness = createTestHost();
      const call = harness.host.run(
        openaiResponsesCompactHttp,
        {
          'http.url': url,
          'http.method': 'POST',
          'http.headers': [['content-type', 'application/json']],
          'http.body': jsonBytes({
            model: 'gpt-cmp',
            previous_response_id: seeded.id,
            input: 'compact now',
          }),
          'serve.startedAt': Date.now(),
        },
        { services: compactServices },
      );
      const res = await call;
      expect(res.http?.status).toBe(200);
      const body = JSON.parse(await readBodyText(harness.host, res.http?.body ?? null)) as OpenAIResponsesCompactionResultEx;
      expect(body.object).toBe('response.compaction');
      // Exclusive cached tokens (200 + 50 = 250) normalized before client output & metering.
      expect(body.usage?.input_tokens).toBe(250);
      expect(body.usage?.input_tokens_details?.cached_tokens).toBe(50);
      expect(body.output.some(item => item.type === 'compaction')).toBe(true);
      harness.host.discard(call);
      harness.host.close();
      await harness.flushBackground();
      expect(harness.errors).toEqual([]);
    }

    expect(seenModels).toEqual(['gpt-cmp', 'gpt-cmp']);
    const usageRecords = await repo.usage.listAll();
    expect(usageRecords.length).toBe(1);
    // Seed turn (20 input, 8 output) + 2 compact calls x (200 non-cached input, 50 cache read, 40 output)
    expect(usageMetric(usageRecords[0], 'input_tokens')).toBe(420);
    expect(usageMetric(usageRecords[0], 'input_cache_read_tokens')).toBe(100);
    expect(usageMetric(usageRecords[0], 'output_tokens')).toBe(88);
  });

  test('fallback compaction shim translates via geminiGenerateContent and aggregates multi-call simulation usage into Dump v1', async () => {
    let geminiCalls = 0;
    const plugin = createMockUpstreamPlugin('custom', {
      geminiGenerateContent: createMockUpstreamPipeline('geminiGenerateContent', async ({ scope }) => {
        geminiCalls += 1;
        // First simulation call returns empty text so the shim retries with the legacy summarizer!
        const text = geminiCalls === 1 ? '   ' : 'Condensed handoff summary from Gemini.';
        const events: GeminiGenerateContentStreamEvent[] = [
          {
            candidates: [{
              index: 0,
              content: { role: 'model', parts: [{ text }] },
              finishReason: 'STOP',
            }],
            usageMetadata: geminiCalls === 1
              ? { promptTokenCount: 100, candidatesTokenCount: 5, totalTokenCount: 105 }
              : { promptTokenCount: 110, candidatesTokenCount: 35, totalTokenCount: 145 },
          },
        ];
        return {
          http: httpHead(200),
          outcome: { kind: 'stream', stream: streamFromItems(scope, events.map(value => ({ ok: true as const, value }))) },
        };
      }),
    });

    const { openaiResponsesCompactHttp } = assembleResponsesPipelines({ plugins: [plugin] });
    const dumpStubs = installDumpStubs(initDumpStore, initDumpBroker);
    const dumpWrites: Promise<unknown>[] = [];
    const apiKey = buildTestApiKey({ id: 'key_cmp_shim', dumpRetentionSeconds: 3600 });
    const dump = new DumpAccumulator(
      apiKey,
      { method: 'POST', path: '/v1/responses/compact', headers: [], bodyByteLength: 0, streamError: null },
      new Uint8Array(),
      Date.now(),
      work => { dumpWrites.push(work); },
      false,
    );
    const { repo, services } = await createResponsesTestServices({ apiKey, dump });
    await seedChatModel(repo, {
      upstreamId: 'up_cmp_gem',
      modelId: 'gemini-cmp',
      endpoints: { geminiGenerateContent: {} },
    });

    const harness = createTestHost();
    const call = harness.host.run(
      openaiResponsesCompactHttp,
      {
        'http.url': 'https://gateway.local/v1/responses/compact',
        'http.method': 'POST',
        'http.headers': [['content-type', 'application/json']],
        'http.body': jsonBytes({
          model: 'gemini-cmp',
          input: [{ type: 'message', role: 'user', content: 'long conversation to summarize' }],
        }),
        'serve.startedAt': Date.now(),
      },
      { services },
    );
    const res = await call;
    expect(res.http?.status).toBe(200);
    expect(geminiCalls).toBe(2);
    expect(res.candidate?.targetApi).toBe('geminiGenerateContent');
    const bodyText = await readBodyText(harness.host, res.http?.body ?? null);
    const body = JSON.parse(bodyText) as OpenAIResponsesCompactionResultEx;
    expect(body.object).toBe('response.compaction');
    expect(body.output.some(item => item.type === 'compaction')).toBe(true);

    // Multi-call usage merges attempt 1 (100/5) + attempt 2 (110/35) = (210/40)
    expect(res.usage).toBeDefined();
    expect(res.candidate).toBeDefined();
    const obs = await harness.host.read(res.usage!);
    expect(tokenUsageFromObservation(obs)?.input).toBe(210);
    expect(tokenUsageFromObservation(obs)?.output).toBe(40);
    await recordSelectedDumpMetadata(dump, res.candidate!, Promise.resolve(obs));
    const finalized = dump.finalize(new Response(bodyText, { status: 200, headers: { 'content-type': 'application/json' } }));
    await finalized.text();
    await Promise.all(dumpWrites);
    expect(dumpStubs.stored[0]?.record.meta.inputTokens).toBe(210);
    expect(dumpStubs.stored[0]?.record.meta.outputTokens).toBe(40);
    // Interior compaction stream frames must not turn the Dump v1 JSON body into a stream body.
    expect(dumpStubs.stored[0]?.record.response.body.type).toBe('bytes');

    harness.host.discard(call);
    harness.host.close();
    await harness.flushBackground();
    expect(harness.errors).toEqual([]);
  });

  test('compaction decryption aggregates native + replay usage into Dump v1 with zero leaks', async () => {
    const plugin = createMockUpstreamPlugin('custom', {
      openaiResponsesCompact: createMockOperationPipeline('openaiResponsesCompact', async () => ({
        http: httpHead(200),
        outcome: {
          kind: 'result',
          result: {
            id: 'cmp_dec_1',
            object: 'response.compaction',
            created_at: 1_700_000_000,
            output: [
              { type: 'compaction', id: 'cmp_item_dec', encrypted_content: 'opaque-secret' },
            ],
            usage: { input_tokens: 300, output_tokens: 50, total_tokens: 350 },
          },
        },
      })),
      openaiResponses: createMockUpstreamPipeline('openaiResponses', async ({ payload, scope }) => {
        const events = responsesTextEvents(payload.model, 'Decrypted plain summary text.', {
          id: 'resp_replay_1',
          usage: { input_tokens: 60, output_tokens: 30, total_tokens: 90 },
        });
        return {
          http: httpHead(200),
          outcome: { kind: 'stream', stream: streamFromItems(scope, events.map(value => ({ ok: true as const, value }))) },
        };
      }),
    });

    const { openaiResponsesCompactHttp } = assembleResponsesPipelines({ plugins: [plugin] });
    const dumpStubs = installDumpStubs(initDumpStore, initDumpBroker);
    const dumpWrites: Promise<unknown>[] = [];
    const apiKey = buildTestApiKey({ id: 'key_cmp_dec', dumpRetentionSeconds: 3600 });
    const dump = new DumpAccumulator(
      apiKey,
      { method: 'POST', path: '/v1/responses/compact', headers: [], bodyByteLength: 0, streamError: null },
      new Uint8Array(),
      Date.now(),
      work => { dumpWrites.push(work); },
      false,
    );
    const { repo, services } = await createResponsesTestServices({ apiKey, dump });
    await seedChatModel(repo, {
      upstreamId: 'up_dec',
      modelId: 'gpt-dec',
      endpoints: { openaiResponses: {} },
      enabledFlags: ['openai-responses-compact-decrypt'],
    });

    const harness = createTestHost();
    const call = harness.host.run(
      openaiResponsesCompactHttp,
      {
        'http.url': 'https://gateway.local/v1/responses/compact',
        'http.method': 'POST',
        'http.headers': [['content-type', 'application/json']],
        'http.body': jsonBytes({ model: 'gpt-dec', input: 'decrypt this' }),
        'serve.startedAt': Date.now(),
      },
      { services },
    );
    const res = await call;
    expect(res.http?.status).toBe(200);
    const bodyText = await readBodyText(harness.host, res.http?.body ?? null);
    const body = JSON.parse(bodyText) as OpenAIResponsesCompactionResultEx;
    expect(body.usage?.input_tokens).toBe(360);
    expect(body.usage?.output_tokens).toBe(80);
    const obs = await harness.host.read(res.usage!);
    expect(tokenUsageFromObservation(obs)?.input).toBe(360);
    expect(tokenUsageFromObservation(obs)?.output).toBe(80);
    await recordSelectedDumpMetadata(dump, res.candidate!, Promise.resolve(obs));
    const finalized = dump.finalize(new Response(bodyText, { status: 200, headers: { 'content-type': 'application/json' } }));
    await finalized.text();
    await Promise.all(dumpWrites);
    expect(dumpStubs.stored[0]?.record.meta.inputTokens).toBe(360);
    expect(dumpStubs.stored[0]?.record.meta.outputTokens).toBe(80);
    expect(dumpStubs.stored[0]?.record.response.body.type).toBe('bytes');

    harness.host.discard(call);
    harness.host.close();
    await harness.flushBackground();
    expect(harness.errors).toEqual([]);
  });

  test('preserves upstream errors verbatim, records dump.error, rejects missing usage with 502, and preserves response facts via createResponseCanary', async () => {
    const opaqueBodyObj = { error: { message: 'compact upstream 429', code: 'rate_limit' } };
    const plugin = createMockUpstreamPlugin('custom', {
      openaiResponses: createMockUpstreamPipeline('openaiResponses', async () => ({
        http: httpHead(500),
        outcome: { kind: 'error', source: 'upstream', error: 'unused' },
      })),
      openaiResponsesCompact: createMockOperationPipeline('openaiResponsesCompact', async ({ payload }) => {
        const first = payload.input[0];
        const mode = first?.type === 'message' && typeof first.content === 'string'
          ? first.content
          : 'canary';
        if (mode === 'missing-usage') {
          return {
            http: httpHead(200, [['x-upstream-trace', 'trace-123']]),
            outcome: {
              kind: 'result',
              result: {
                id: 'cmp_no_usage',
                object: 'response.compaction',
                created_at: 1_700_000_000,
                output: [],
              },
            },
          };
        }
        return {
          http: httpHead(429, [['x-compact-upstream', 'opaque-header']]),
          outcome: { kind: 'error', source: 'upstream', error: opaqueBodyObj },
        };
      }),
    });

    const { openaiResponsesCompactHttp } = assembleResponsesPipelines({ plugins: [plugin] });
    const dumpStubs = installDumpStubs(initDumpStore, initDumpBroker);
    const dumpWrites: Promise<unknown>[] = [];
    const apiKey = buildTestApiKey({ id: 'key_cmp_err', dumpRetentionSeconds: 3600 });
    const dump = new DumpAccumulator(
      apiKey,
      { method: 'POST', path: '/v1/responses/compact', headers: [], bodyByteLength: 0, streamError: null },
      new Uint8Array(),
      Date.now(),
      work => { dumpWrites.push(work); },
      false,
    );
    const { repo, services } = await createResponsesTestServices({ apiKey, dump });
    await seedChatModel(repo, {
      upstreamId: 'up_cmp_err',
      modelId: 'gpt-cmp-err',
      endpoints: { openaiResponses: {} },
    });

    // Opaque error preservation + dump?.error
    const hCanary = createTestHost();
    const callCanary = hCanary.host.run(
      openaiResponsesCompactHttp,
      {
        'http.url': 'https://gateway.local/v1/responses/compact',
        'http.method': 'POST',
        'http.headers': [['content-type', 'application/json']],
        'http.body': jsonBytes({
          model: 'gpt-cmp-err',
          input: [{ type: 'message', role: 'user', content: 'canary' }],
        }),
        'serve.startedAt': Date.now(),
      },
      { services },
    );
    const resCanary = await callCanary;
    expect(resCanary.http?.status).toBe(429);
    expect(getHeader(resCanary.http?.headers ?? [], 'x-compact-upstream')).toBe('opaque-header');
    expect(JSON.parse(await readBodyText(hCanary.host, resCanary.http?.body ?? null))).toEqual(opaqueBodyObj);
    dump.finalize(429, []);
    await Promise.all(dumpWrites);
    expect(dumpStubs.stored[0]?.record.meta.error).toEqual({ kind: 'upstream' });
    hCanary.host.discard(callCanary);
    hCanary.host.close();
    await hCanary.flushBackground();
    expect(hCanary.errors).toEqual([]);

    // Missing usage returns 502 while preserving upstream headers and recording zero billed requests.
    const { services: missingServices } = await createResponsesTestServices({ repo, apiKey });
    const hMissing = createTestHost();
    const callMissing = hMissing.host.run(
      openaiResponsesCompactHttp,
      {
        'http.url': 'https://gateway.local/v1/responses/compact',
        'http.method': 'POST',
        'http.headers': [['content-type', 'application/json']],
        'http.body': jsonBytes({
          model: 'gpt-cmp-err',
          input: [{ type: 'message', role: 'user', content: 'missing-usage' }],
        }),
        'serve.startedAt': Date.now(),
      },
      { services: missingServices },
    );
    const resMissing = await callMissing;
    expect(resMissing.http?.status).toBe(502);
    expect(getHeader(resMissing.http?.headers ?? [], 'x-upstream-trace')).toBe('trace-123');
    hMissing.host.discard(callMissing);
    hMissing.host.close();
    await hMissing.flushBackground();
    expect(hMissing.errors).toEqual([]);
    expect(await repo.usage.listAll()).toEqual([]);

    // Pipeline response-fact canary through compact through-stages
    const canary = createResponseCanary(openaiResponsesCompactSpace, 'openai-responses-compact-stages');
    const ending = openaiResponsesCompactSpace.defineStage({
      name: 'compact-canary.terminal',
      request: {
        needs: {
          upstream: required<UpstreamSnapshot>(),
          model: required<UpstreamModelSnapshot>(),
          payload: required<CanonicalOpenAIResponsesCompactPayload>(),
        },
      },
      return: {
        provides: {
          http: required<ReturnType<typeof httpHead> | null>(),
          outcome: required<UpstreamOutcome<'openaiResponsesCompact'>>(),
        },
      },
      async execute() {
        return {
          http: httpHead(200),
          outcome: {
            kind: 'result',
            result: {
              id: 'cmp_canary_1',
              object: 'response.compaction',
              created_at: 1_700_000_000,
              output: [{ type: 'compaction', id: 'cmp_item_c', encrypted_content: 'opaque' }],
              usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
            },
          },
        };
      },
    });
    const entry = asEntry(canary.space.compose('test.compact-canary', {
      entry: {
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        aliasRules: optional<AliasRules>(),
        delivery: required<ChatDelivery>(),
        payload: required<CanonicalOpenAIResponsesCompactPayload>(),
      },
      exit: {
        http: required<ReturnType<typeof httpHead> | null>(),
        [canary.key]: optional<symbol>(),
      },
      stages: [
        encodeOpenAIResponsesCompact,
        openAIResponsesCompactClientOutput,
        wrapOpenAIResponsesCompactAffinity,
        applyOpenAIResponsesCompactCollaboration,
        normalizeOpenAIResponsesCompactUsage,
        canary.inject,
      ],
      ending,
    }));

    const hPipe = createTestHost();
    const pipeCall = hPipe.host.run(
      entry,
      {
        upstream: stubUpstreamSnapshot({ id: 'up_cmp_err' }),
        model: stubUpstreamModelSnapshot({
          id: 'gpt-cmp-err',
          endpoints: { openaiResponses: {} },
          enabledFlags: ['openai-responses-collaboration-shim', 'usage-exclusive-cached-tokens'],
        }),
        delivery: { stream: false, createdAt: Math.floor(Date.now() / 1000) },
        payload: { model: 'gpt-cmp-err', input: [{ type: 'message', role: 'user', content: 'hi' }] },
      },
      { services },
    );
    const pipeRes = await pipeCall;
    expect(pipeRes.http?.status).toBe(200);
    assertResponseCanary(pipeRes, canary.token);
    hPipe.host.discard(pipeCall);
    hPipe.host.close();
    await hPipe.flushBackground();
    expect(hPipe.errors).toEqual([]);
  });

  test('compact route (simulated & decrypted) and failover preserve response canary facts', async () => {
    const { services } = await createResponsesTestServices();

    const pluginWithCompact = createMockUpstreamPlugin('custom', {
      openaiResponsesCompact: createMockOperationPipeline('openaiResponsesCompact', async () => ({
        http: httpHead(500),
        outcome: { kind: 'error', source: 'local', error: {} },
      })),
    });
    const compactCanary = createResponseCanary(openaiResponsesCompactSpace, 'compact-route-failover');
    const responsesSpace = chatFactsFor<'openaiResponses'>();
    const genCanary = createResponseCanary(responsesSpace, 'compact-generate-canary');
    const compactTarget = compactCanary.space.compose('test.compact-target-canary', {
      entry: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        aliasRules: optional<AliasRules>(),
        payload: required<CanonicalOpenAIResponsesCompactPayload>(),
      },
      exit: {
        http: required<ReturnType<typeof httpHead> | null>(),
        outcome: required<UpstreamOutcome<'openaiResponsesCompact'>>(),
        usage: optional<Deferred<UsageObservation>>(),
        [compactCanary.key]: required<symbol>(),
      },
      stages: [compactCanary.inject],
      ending: openaiResponsesCompactSpace.defineStage({
        name: 'test.compact-target-canary.end',
        request: {
          needs: {
            'http.headers': required<HttpHeaders>(),
            upstream: required<UpstreamSnapshot>(),
            model: required<UpstreamModelSnapshot>(),
            aliasRules: optional<AliasRules>(),
            payload: required<CanonicalOpenAIResponsesCompactPayload>(),
          },
        },
        return: {
          provides: {
            http: required<ReturnType<typeof httpHead> | null>(),
            outcome: required<UpstreamOutcome<'openaiResponsesCompact'>>(),
            usage: optional<Deferred<UsageObservation>>(),
          },
        },
        async execute(_facts, scope) {
          return {
            http: httpHead(200),
            outcome: {
              kind: 'result',
              result: {
                id: 'cmp_route_c',
                object: 'response.compaction',
                created_at: 1_700_000_000,
                output: [{ type: 'compaction', id: 'cmp_route_item', encrypted_content: 'opaque' }],
                usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
              },
            },
            usage: scope.createDeferred<UsageObservation>(async () => ({ kind: 'observed', usage: [] })),
          };
        },
      }),
    });
    const generateTarget = genCanary.space.compose('test.compact-gen-target-canary', {
      entry: chatBodyEntrySlots<'openaiResponses'>(),
      exit: {
        ...chatBodyExitSlots<'openaiResponses'>(),
        [genCanary.key]: required<symbol>(),
      },
      stages: [genCanary.inject],
      ending: responsesSpace.defineStage({
        name: 'test.compact-gen-target-canary.end',
        request: { needs: chatBodyEntrySlots<'openaiResponses'>() },
        return: { provides: chatBodyExitSlots<'openaiResponses'>() },
        async execute(facts, scope) {
          const events = responsesTextEvents(facts.payload.model, 'Canary summary text.');
          return {
            http: httpHead(200),
            outcome: { kind: 'stream', stream: streamFromItems(scope, events.map(value => ({ ok: true as const, value }))) },
            usage: scope.createDeferred<UsageObservation>(async () => ({ kind: 'observed', usage: [] })),
          };
        },
      }),
    });

    const simEntry = asEntry(compactCanary.space.compose('test.compact-sim-route-canary', {
      entry: {
        'http.headers': required<HttpHeaders>(),
        compactTargets: required<readonly CompactAttemptTarget[]>(),
      },
      exit: {
        http: required<ReturnType<typeof httpHead> | null>(),
        outcome: required<UpstreamOutcome<'openaiResponsesCompact'>>(),
        usage: optional<Deferred<UsageObservation>>(),
        candidate: required<SelectedCandidate>(),
        [compactCanary.key]: required<symbol>(),
      },
      stages: [failoverOpenAIResponsesCompact],
      ending: createRouteOpenAIResponsesCompactStage([pluginWithCompact]),
      targets: { compact: compactTarget, generate: generateTarget },
    }));

    for (const branch of ['simulated', 'decrypted'] as const) {
      const hBranch = createTestHost();
      const targetModel = stubUpstreamModelSnapshot({
        id: `gpt-route-${branch}`,
        endpoints: { openaiResponses: {} },
        enabledFlags: branch === 'simulated'
          ? ['openai-responses-compact-shim']
          : ['openai-responses-compact-decrypt'],
      });
      const callBranch = hBranch.host.run(
        simEntry,
        {
          'http.headers': [],
          compactTargets: [{
            upstream: stubUpstreamSnapshot({ id: 'up_route_c' }),
            model: targetModel,
            operation: 'openaiResponses',
            payload: { model: targetModel.id, input: [{ type: 'message', role: 'user', content: 'hi' }] },
          }],
        },
        { services },
      );
      const resBranch = await callBranch;
      expect(resBranch.outcome.kind).toBe('result');
      assertResponseCanary(resBranch, branch === 'simulated' ? genCanary.token : compactCanary.token);
      hBranch.host.discard(callBranch);
      hBranch.host.close();
      await hBranch.flushBackground();
      expect(hBranch.errors).toEqual([]);
    }
  });

  test('compact client-output rejects missing delivery.createdAt loudly', async () => {
    const { services } = await createResponsesTestServices();
    const missingCreatedAtEntry = asEntry(openaiResponsesCompactSpace.compose('test.compact-missing-createdat', {
      entry: {
        delivery: required<ChatDelivery>(),
        payload: required<CanonicalOpenAIResponsesCompactPayload>(),
      },
      exit: {
        http: required<ReturnType<typeof httpHead> | null>(),
        outcome: required<UpstreamOutcome<'openaiResponsesCompact'>>(),
      },
      stages: [openAIResponsesCompactClientOutput],
      ending: openaiResponsesCompactSpace.defineStage({
        name: 'test.compact-missing-createdat.end',
        request: { needs: { payload: required<CanonicalOpenAIResponsesCompactPayload>() } },
        return: {
          provides: {
            http: required<ReturnType<typeof httpHead> | null>(),
            outcome: required<UpstreamOutcome<'openaiResponsesCompact'>>(),
          },
        },
        async execute() {
          return { http: httpHead(500), outcome: { kind: 'error', source: 'local', error: {} } };
        },
      }),
    }));
    const hNoCreated = createTestHost();
    const noCreatedCall = hNoCreated.host.run(
      missingCreatedAtEntry,
      {
        delivery: { stream: false },
        payload: { model: 'gpt-x', input: [{ type: 'message', role: 'user', content: 'hi' }] },
      },
      { services },
    );
    await expect(noCreatedCall).rejects.toThrow('OpenAI Responses delivery requires createdAt');
    hNoCreated.host.discard(noCreatedCall);
    hNoCreated.host.close();
    await hNoCreated.flushBackground();
    expect(hNoCreated.errors).toEqual([]);
  });

  test('compact failover retains the earliest Retry-After failure, stops on abort, and HTTP surfaces previous_response_not_found / missing item_reference', async () => {
    const { repo, apiKey, services } = await createResponsesTestServices();

    for (const failMode of ['retry-after-earliest', 'abort-stops-failover'] as const) {
      const attempted: string[] = [];
      const hFailover = createTestHost();
      const failoverEntry = asEntry(openaiResponsesCompactSpace.compose(`test.compact-failover.${failMode}`, {
        entry: {
          compactTargets: required<readonly CompactAttemptTarget[]>(),
        },
        exit: {
          http: required<ReturnType<typeof httpHead> | null>(),
          outcome: required<UpstreamOutcome<'openaiResponsesCompact'>>(),
          candidate: required<SelectedCandidate>(),
        },
        stages: [failoverOpenAIResponsesCompact],
        ending: openaiResponsesCompactSpace.defineStage({
          name: `test.compact-failover.${failMode}.end`,
          request: {
            needs: {
              upstream: required<UpstreamSnapshot>(),
              model: required<UpstreamModelSnapshot>(),
              target: required<ChatTargetApi>(),
              payload: required<CanonicalOpenAIResponsesCompactPayload>(),
            },
          },
          return: {
            provides: {
              http: required<ReturnType<typeof httpHead> | null>(),
              outcome: required<UpstreamOutcome<'openaiResponsesCompact'>>(),
            },
          },
          async execute(facts) {
            attempted.push(facts.upstream.id);
            if (failMode === 'abort-stops-failover' && facts.upstream.id === 'up_1') {
              hFailover.controller.abort(new Error('client-aborted-failover'));
              return { http: httpHead(499), outcome: { kind: 'error', source: 'local', error: { error: { message: 'aborted' } } } };
            }
            const retryAfter = facts.upstream.id === 'up_1' ? '60' : facts.upstream.id === 'up_2' ? '5' : undefined;
            return {
              http: httpHead(429, retryAfter === undefined ? [] : [['retry-after', retryAfter]]),
              outcome: { kind: 'error', source: 'upstream', error: { error: { message: `failed-${facts.upstream.id}` } } },
            };
          },
        }),
      }));

      const makeTarget = (id: string): CompactAttemptTarget => ({
        upstream: stubUpstreamSnapshot({ id }),
        model: stubUpstreamModelSnapshot({ id: 'gpt-fo', endpoints: { openaiResponses: {} } }),
        operation: 'openaiResponses',
        payload: { model: 'gpt-fo', input: [{ type: 'message', role: 'user', content: 'hi' }] },
      });
      const foCall = hFailover.host.run(
        failoverEntry,
        { compactTargets: [makeTarget('up_1'), makeTarget('up_2'), makeTarget('up_3')] },
        { services },
      );
      const foRes = await foCall;
      if (failMode === 'retry-after-earliest') {
        expect(attempted).toEqual(['up_1', 'up_2', 'up_3']);
        expect(foRes.candidate.upstream.id).toBe('up_2');
      } else {
        expect(attempted).toEqual(['up_1']);
        expect(foRes.candidate.upstream.id).toBe('up_1');
      }
      hFailover.host.discard(foCall);
      hFailover.host.close();
      await hFailover.flushBackground();
      expect(hFailover.errors).toEqual([]);
    }

    const noopPlugin = createMockUpstreamPlugin('custom', {
      openaiResponsesCompact: createMockOperationPipeline('openaiResponsesCompact', async () => ({
        http: httpHead(500),
        outcome: { kind: 'error', source: 'local', error: {} },
      })),
    });
    const { openaiResponsesCompactHttp } = assembleResponsesPipelines({ plugins: [noopPlugin] });
    await seedChatModel(repo, {
      upstreamId: 'up_state_cmp',
      modelId: 'gpt-state-cmp',
      endpoints: { openaiResponses: {} },
    });

    const { services: sPrev } = await createResponsesTestServices({ repo, apiKey });
    const hPrev = createTestHost();
    const prevCall = hPrev.host.run(
      openaiResponsesCompactHttp,
      {
        'http.url': 'https://gateway.local/v1/responses/compact',
        'http.method': 'POST',
        'http.headers': [['content-type', 'application/json']],
        'http.body': jsonBytes({
          model: 'gpt-state-cmp',
          previous_response_id: 'resp_does_not_exist',
          input: 'hi',
        }),
        'serve.startedAt': Date.now(),
      },
      { services: sPrev },
    );
    const prevRes = await prevCall;
    expect(prevRes.http?.status).toBe(400);
    const prevErr = JSON.parse(await readBodyText(hPrev.host, prevRes.http?.body ?? null)) as {
      error: { code: string; param: string };
    };
    expect(prevErr.error.code).toBe('previous_response_not_found');
    expect(prevErr.error.param).toBe('previous_response_id');
    hPrev.host.discard(prevCall);
    hPrev.host.close();
    await hPrev.flushBackground();
    expect(hPrev.errors).toEqual([]);

    const { services: sItem } = await createResponsesTestServices({ repo, apiKey });
    const hItem = createTestHost();
    const itemCall = hItem.host.run(
      openaiResponsesCompactHttp,
      {
        'http.url': 'https://gateway.local/v1/responses/compact',
        'http.method': 'POST',
        'http.headers': [['content-type', 'application/json']],
        'http.body': jsonBytes({
          model: 'gpt-state-cmp',
          input: [{ type: 'item_reference', id: 'msg_missing_item' }],
        }),
        'serve.startedAt': Date.now(),
      },
      { services: sItem },
    );
    const itemRes = await itemCall;
    expect(itemRes.http?.status).toBe(404);
    const itemErr = JSON.parse(await readBodyText(hItem.host, itemRes.http?.body ?? null)) as {
      error: { message: string };
    };
    expect(itemErr.error.message).toContain('msg_missing_item');
    hItem.host.discard(itemCall);
    hItem.host.close();
    await hItem.flushBackground();
    expect(hItem.errors).toEqual([]);
  });
});
