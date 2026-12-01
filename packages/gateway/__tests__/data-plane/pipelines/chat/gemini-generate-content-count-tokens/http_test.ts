import { expect, test } from 'vitest';

import { normalizeGeminiGenerateContentError } from '../../../../../src/data-plane/pipelines/chat/gemini-generate-content/lib/errors.ts';
import { createGeminiGenerateContentCountTokensHttpPipeline } from '../../../../../src/data-plane/pipelines/chat/gemini-generate-content-count-tokens/http.ts';
import { geminiGenerateContentCountTokensSpace } from '../../../../../src/data-plane/pipelines/chat/gemini-generate-content-count-tokens/lib/facts.ts';
import { buildGeminiGenerateContentCountTokensTargets } from '../../../../../src/data-plane/pipelines/chat/gemini-generate-content-count-tokens/stages/build-targets.ts';
import { parseGeminiGenerateContentCountTokens } from '../../../../../src/data-plane/pipelines/chat/gemini-generate-content-count-tokens/stages/parse.ts';
import { prepareGeminiGenerateContentCountTokens } from '../../../../../src/data-plane/pipelines/chat/gemini-generate-content-count-tokens/stages/prepare.ts';
import type { CandidateEntry, SelectedCandidate } from '../../../../../src/data-plane/pipelines/common/facts.ts';
import { createEncodeJsonStage } from '../../../../../src/data-plane/pipelines/common/stages/encode-json.ts';
import { createTargetFailoverStage } from '../../../../../src/data-plane/pipelines/common/stages/target-failover.ts';
import { DumpAccumulator } from '../../../../../src/dump/accumulator.ts';
import { initDumpBroker, initDumpStore } from '../../../../../src/dump/registry.ts';
import { MODEL_CATALOG_REVISION } from '../../../../../src/repo/models-cache-contract.ts';
import type { UpstreamRepo } from '../../../../../src/repo/types.ts';
import { installDumpStubs } from '../../../../dump/test-fixtures.ts';
import { buildCustomUpstreamRecord } from '../../../../test-utils/app.ts';
import { buildTestApiKey, createTestGatewayServices, createTestHost, emptyFlagDefaults, httpHead } from '../../common/helpers.ts';
import { getHeader, type HttpHeaders, type HttpResponseFact } from '@floway-dev/http';
import { asEntry, optional, required } from '@floway-dev/pipeline';
import type { AnthropicMessagesCountTokensPayload } from '@floway-dev/protocols/anthropic-messages';
import type { AliasRules } from '@floway-dev/protocols/common';
import type { GeminiGenerateContentCountTokensPayload } from '@floway-dev/protocols/gemini-generate-content';
import { assertResponseCanary, createResponseCanary, stubUpstreamModelSnapshot, stubUpstreamSnapshot } from '@floway-dev/test-utils';
import {
  upstreamFactsFor,
  type UpstreamModel,
  type UpstreamModelSnapshot,
  type UpstreamOutcome,
  type UpstreamPlugin,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const seedChatUpstream = async (
  upstreams: UpstreamRepo,
  id: string,
  sortOrder: number,
  modelId: string,
  endpoints: UpstreamModel['endpoints'],
): Promise<void> => {
  await upstreams.insert({
    upstream: buildCustomUpstreamRecord({ id, sortOrder }),
    modelsWrite: {
      models: [{
        source: 'manual',
        model: {
          id: modelId,
          upstreamModelId: `${modelId}-raw`,
          kind: 'chat',
          limits: {},
          endpoints,
          opaqueBlobCompatibilityScope: { bindToUpstream: true },
          enabledFlags: new Set(),
        },
      }],
      cacheAction: { kind: 'set-fresh', revision: MODEL_CATALOG_REVISION, fetchedAt: Date.now() },
    },
  });
};

const makeCountTokensPlugin = (handlers: {
  gemini?: (facts: {
    readonly 'http.headers': HttpHeaders;
    readonly upstream: UpstreamSnapshot;
    readonly model: UpstreamModelSnapshot;
    readonly payload: GeminiGenerateContentCountTokensPayload;
  }) => Promise<{
    readonly http: HttpResponseFact | null;
    readonly outcome: UpstreamOutcome<'geminiGenerateContentCountTokens'>;
  }>;
  anthropic?: (facts: {
    readonly 'http.headers': HttpHeaders;
    readonly upstream: UpstreamSnapshot;
    readonly model: UpstreamModelSnapshot;
    readonly payload: AnthropicMessagesCountTokensPayload;
  }) => Promise<{
    readonly http: HttpResponseFact | null;
    readonly outcome: UpstreamOutcome<'anthropicMessagesCountTokens'>;
  }>;
}): UpstreamPlugin => {
  let geminiPipeline: UpstreamPlugin['pipelines']['geminiGenerateContentCountTokens'];
  if (handlers.gemini !== undefined) {
    const space = upstreamFactsFor<'geminiGenerateContentCountTokens'>();
    const stage = space.defineStage({
      name: 'mock.custom.geminiGenerateContentCountTokens',
      request: {
        needs: {
          'http.headers': required<HttpHeaders>(),
          upstream: required<UpstreamSnapshot>(),
          model: required<UpstreamModelSnapshot>(),
          payload: required<GeminiGenerateContentCountTokensPayload>(),
        },
      },
      return: {
        provides: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'geminiGenerateContentCountTokens'>>(),
        },
      },
      async execute(facts) {
        return await handlers.gemini!(facts);
      },
    });
    geminiPipeline = space.compose('mock.custom.geminiGenerateContentCountTokens.pipeline', {
      entry: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        payload: required<GeminiGenerateContentCountTokensPayload>(),
      },
      exit: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'geminiGenerateContentCountTokens'>>(),
      },
      stages: [],
      ending: stage,
    });
  }

  let anthropicPipeline: UpstreamPlugin['pipelines']['anthropicMessagesCountTokens'];
  if (handlers.anthropic !== undefined) {
    const space = upstreamFactsFor<'anthropicMessagesCountTokens'>();
    const stage = space.defineStage({
      name: 'mock.custom.anthropicMessagesCountTokens',
      request: {
        needs: {
          'http.headers': required<HttpHeaders>(),
          upstream: required<UpstreamSnapshot>(),
          model: required<UpstreamModelSnapshot>(),
          payload: required<AnthropicMessagesCountTokensPayload>(),
        },
      },
      return: {
        provides: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'anthropicMessagesCountTokens'>>(),
        },
      },
      async execute(facts) {
        return await handlers.anthropic!(facts);
      },
    });
    anthropicPipeline = space.compose('mock.custom.anthropicMessagesCountTokens.pipeline', {
      entry: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        payload: required<AnthropicMessagesCountTokensPayload>(),
      },
      exit: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'anthropicMessagesCountTokens'>>(),
      },
      stages: [],
      ending: stage,
    });
  }

  return {
    kind: 'custom',
    defaultFlags: emptyFlagDefaults,
    getModels: async () => [],
    runScheduledTask: async () => {},
    pipelines: {
      ...(geminiPipeline === undefined ? {} : { geminiGenerateContentCountTokens: geminiPipeline }),
      ...(anthropicPipeline === undefined ? {} : { anthropicMessagesCountTokens: anthropicPipeline }),
    },
  };
};

test('geminiGenerateContentCountTokens native path preserves JSON.rawJSON tokens via klona/json, applies alias rules, and records empty usage', async () => {
  const { repo, services } = createTestGatewayServices();
  await seedChatUpstream(repo.upstreams, 'up_gem', 1, 'gemini-2.5-pro', { geminiGenerateContent: {} });

  const aliasRules: AliasRules = { reasoning: { budget_tokens: 1536 } };
  await repo.modelAliases.insert({
    id: 'alias_gem_rules',
    name: 'gem-aliased',
    kind: 'chat',
    selection: 'first-available',
    displayName: null,
    visibleInModelsList: true,
    targets: [{ target_model_id: 'gemini-2.5-pro', rules: aliasRules }],
    announcedMetadata: null,
    sortOrder: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });

  let capturedPayload: GeminiGenerateContentCountTokensPayload | undefined;
  const plugin = makeCountTokensPlugin({
    gemini: async ({ payload }) => {
      capturedPayload = payload;
      return {
        http: httpHead(200),
        outcome: { kind: 'result', result: { totalTokens: 88 } },
      };
    },
  });

  const entry = asEntry(createGeminiGenerateContentCountTokensHttpPipeline([plugin]));
  const { host, errors, flushBackground } = createTestHost();
  const call = host.run(entry, {
    'http.url': 'https://gateway.test/v1beta/models/models/gem-aliased:countTokens',
    'http.method': 'POST',
    'http.headers': [],
    // `topP: 1.0` uses a raw JSON token that `klona/json` must preserve across affinity + alias rule overlay
    'http.body': encoder.encode('{"generateContentRequest":{"model":"models/gem-aliased","contents":[{"role":"user","parts":[{"text":"hello"}]}],"generationConfig":{"topP":1.0}}}'),
    'serve.startedAt': Date.now(),
  }, { services });

  const answer = await call;
  expect(answer.http?.status).toBe(200);
  expect(JSON.parse(decoder.decode(answer.http!.body as Uint8Array))).toEqual({ totalTokens: 88 });
  expect(capturedPayload?.generateContentRequest?.generationConfig?.thinkingConfig?.thinkingBudget).toBe(1536);
  expect(JSON.stringify(capturedPayload?.generateContentRequest?.generationConfig)).toContain('"topP":1.0');
  expect(await host.read(answer.usage!)).toEqual({ kind: 'observed', usage: [] });
  host.discard(call);
  host.close();
  await flushBackground();
  expect(errors).toEqual([]);
  expect(await repo.usage.listAll()).toEqual([]);
});

test('geminiGenerateContentCountTokens translates to Anthropic count_tokens, reuses trip.error + fallback envelope, and keeps INTERNAL on HTTP 500', async () => {
  const stubs = installDumpStubs(initDumpStore, initDumpBroker);
  const apiKey = buildTestApiKey({ dumpRetentionSeconds: 3600 });
  const { repo } = createTestGatewayServices({ apiKey });
  await seedChatUpstream(repo.upstreams, 'up_anth', 1, 'claude-sonnet-4', { anthropicMessages: {} });

  // 1. Successful translation Gemini -> Anthropic count_tokens -> { totalTokens }
  const okPlugin = makeCountTokensPlugin({
    anthropic: async () => ({
      http: httpHead(200),
      outcome: { kind: 'result', result: { input_tokens: 210 } },
    }),
  });
  const { services } = createTestGatewayServices({ repo, apiKey });
  const hOk = createTestHost();
  const cOk = hOk.host.run(asEntry(createGeminiGenerateContentCountTokensHttpPipeline([okPlugin])), {
    'http.url': 'https://gateway.test/v1/models/claude-sonnet-4:countTokens',
    'http.method': 'POST',
    'http.headers': [],
    'http.body': encoder.encode(JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
    })),
    'serve.startedAt': Date.now(),
  }, { services });
  const aOk = await cOk;
  expect(aOk.http?.status).toBe(200);
  expect(aOk.candidate?.targetApi).toBe('anthropicMessages');
  expect(JSON.parse(decoder.decode(aOk.http!.body as Uint8Array))).toEqual({ totalTokens: 210 });
  expect(await hOk.host.read(aOk.usage!)).toEqual({ kind: 'observed', usage: [] });
  hOk.host.discard(cOk);
  hOk.host.close();
  await hOk.flushBackground();
  expect(hOk.errors).toEqual([]);

  // 2. Translated Anthropic error uses trip.error and preserves semantic headers
  const anthErrPlugin = makeCountTokensPlugin({
    anthropic: async () => ({
      http: httpHead(429, [['retry-after', '15']]),
      outcome: {
        kind: 'error',
        source: 'upstream',
        error: { type: 'error', error: { type: 'rate_limit_error', message: 'Slow down' } },
      },
    }),
  });
  const hTrip = createTestHost();
  const cTrip = hTrip.host.run(asEntry(createGeminiGenerateContentCountTokensHttpPipeline([anthErrPlugin])), {
    'http.url': 'https://gateway.test/v1beta/models/claude-sonnet-4:countTokens',
    'http.method': 'POST',
    'http.headers': [],
    'http.body': encoder.encode(JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] })),
    'serve.startedAt': Date.now(),
  }, { services });
  const aTrip = await cTrip;
  expect(aTrip.http?.status).toBe(429);
  expect(getHeader(aTrip.http!.headers, 'retry-after')).toBe('15');
  expect(JSON.parse(decoder.decode(aTrip.http!.body as Uint8Array))).toMatchObject({
    error: { code: 429, status: 'RESOURCE_EXHAUSTED' },
  });
  await hTrip.host.read(aTrip.usage!);
  hTrip.host.discard(cTrip);
  hTrip.host.close();
  await hTrip.flushBackground();
  expect(hTrip.errors).toEqual([]);

  // 3. Gateway-generated Gemini INTERNAL envelope (http: null upstream transport failure) ALWAYS pairs with HTTP 500 (never 502) and stamps dump.error
  const dumpTasks: Promise<unknown>[] = [];
  const dump = new DumpAccumulator(
    apiKey,
    { method: 'POST', path: '/v1beta/models/claude-sonnet-4:countTokens', headers: [], bodyByteLength: 2, streamError: null },
    new Uint8Array([123, 125]),
    Date.now(),
    p => { dumpTasks.push(p); },
    true,
    undefined,
    repo,
  );
  const { services: dumpServices } = createTestGatewayServices({ repo, apiKey, dump });
  const nullHttpErrPlugin = makeCountTokensPlugin({
    anthropic: async () => ({
      http: null,
      outcome: { kind: 'error', source: 'upstream', error: 'connection reset' },
    }),
  });
  const h500 = createTestHost();
  const c500 = h500.host.run(asEntry(createGeminiGenerateContentCountTokensHttpPipeline([nullHttpErrPlugin])), {
    'http.url': 'https://gateway.test/v1beta/models/claude-sonnet-4:countTokens',
    'http.method': 'POST',
    'http.headers': [],
    'http.body': encoder.encode(JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] })),
    'serve.startedAt': Date.now(),
  }, { services: dumpServices });
  const a500 = await c500;
  expect(a500.http?.status).toBe(500);
  const body500 = JSON.parse(decoder.decode(a500.http!.body as Uint8Array)) as { error: { code: number; status: string } };
  expect(body500.error.code).toBe(500);
  expect(body500.error.status).toBe('INTERNAL');
  await h500.host.read(a500.usage!);
  h500.host.discard(c500);
  h500.host.close();
  await h500.flushBackground();
  expect(h500.errors).toEqual([]);
  dump.finalize(500, []);
  await Promise.all(dumpTasks);
  expect(stubs.stored.at(-1)!.record.meta.error).toEqual({ kind: 'upstream' });

  // 4. Non-JSON/unrecognized translated error body falls back to Google RPC envelope (and unmapped 418 -> INTERNAL -> HTTP 500)
  const fallbackPlugin = makeCountTokensPlugin({
    anthropic: async () => ({
      http: httpHead(418),
      outcome: { kind: 'error', source: 'upstream', error: 'plain text teapot' },
    }),
  });
  const hFallback = createTestHost();
  const cFallback = hFallback.host.run(asEntry(createGeminiGenerateContentCountTokensHttpPipeline([fallbackPlugin])), {
    'http.url': 'https://gateway.test/v1beta/models/claude-sonnet-4:countTokens',
    'http.method': 'POST',
    'http.headers': [],
    'http.body': encoder.encode(JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] })),
    'serve.startedAt': Date.now(),
  }, { services });
  const aFallback = await cFallback;
  expect(aFallback.http?.status).toBe(500);
  expect(JSON.parse(decoder.decode(aFallback.http!.body as Uint8Array))).toMatchObject({
    error: { code: 500, status: 'INTERNAL', message: 'plain text teapot' },
  });
  await hFallback.host.read(aFallback.usage!);
  hFallback.host.discard(cFallback);
  hFallback.host.close();
  await hFallback.flushBackground();
  expect(hFallback.errors).toEqual([]);

  // 4b. Invalid generateContentRequest.contents returns 400 and malformed JSON still stamps requestedModel in dump
  const parseDumpTasks: Promise<unknown>[] = [];
  const parseDump = new DumpAccumulator(
    apiKey,
    { method: 'POST', path: '/v1beta/models/gemini-2.5-pro:countTokens', headers: [], bodyByteLength: 4, streamError: null },
    encoder.encode('{bad'),
    Date.now(),
    p => { parseDumpTasks.push(p); },
    true,
    undefined,
    repo,
  );
  const { services: parseDumpServices } = createTestGatewayServices({ repo, apiKey, dump: parseDump });
  const hBadBody = createTestHost();
  const cBadJson = hBadBody.host.run(asEntry(createGeminiGenerateContentCountTokensHttpPipeline([okPlugin])), {
    'http.url': 'https://gateway.test/v1beta/models/gemini-2.5-pro:countTokens',
    'http.method': 'POST',
    'http.headers': [],
    'http.body': encoder.encode('{bad'),
    'serve.startedAt': Date.now(),
  }, { services: parseDumpServices });
  expect((await cBadJson).http?.status).toBe(500);
  hBadBody.host.discard(cBadJson);
  parseDump.finalize(500, []);
  await Promise.all(parseDumpTasks);
  expect(stubs.stored.at(-1)!.record.meta.model).toBe('gemini-2.5-pro');

  const cBadContents = hBadBody.host.run(asEntry(createGeminiGenerateContentCountTokensHttpPipeline([okPlugin])), {
    'http.url': 'https://gateway.test/v1beta/models/gemini-2.5-pro:countTokens',
    'http.method': 'POST',
    'http.headers': [],
    'http.body': encoder.encode(JSON.stringify({ generateContentRequest: { contents: 'not-an-array' } })),
    'serve.startedAt': Date.now(),
  }, { services });
  expect((await cBadContents).http?.status).toBe(400);
  hBadBody.host.discard(cBadContents);
  hBadBody.host.close();
  await hBadBody.flushBackground();
  expect(hBadBody.errors).toEqual([]);

  // 4c. Native Gemini unmapped 418 error and gateway-generated INTERNAL with 502 head both emit HTTP 500
  await seedChatUpstream(repo.upstreams, 'up_gem_err', 1, 'gemini-err', { geminiGenerateContent: {} });
  const gem418Plugin = makeCountTokensPlugin({
    gemini: async () => ({
      http: httpHead(418),
      outcome: { kind: 'error', source: 'upstream', error: 'unmapped teapot' },
    }),
  });
  const hGem418 = createTestHost();
  const cGem418 = hGem418.host.run(asEntry(createGeminiGenerateContentCountTokensHttpPipeline([gem418Plugin])), {
    'http.url': 'https://gateway.test/v1beta/models/gemini-err:countTokens',
    'http.method': 'POST',
    'http.headers': [],
    'http.body': encoder.encode(JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] })),
    'serve.startedAt': Date.now(),
  }, { services });
  const aGem418 = await cGem418;
  expect(aGem418.http?.status).toBe(500);
  expect(JSON.parse(decoder.decode(aGem418.http!.body as Uint8Array))).toMatchObject({
    error: { code: 500, status: 'INTERNAL', message: 'unmapped teapot' },
  });
  await hGem418.host.read(aGem418.usage!);
  hGem418.host.discard(cGem418);
  hGem418.host.close();
  await hGem418.flushBackground();
  expect(hGem418.errors).toEqual([]);

  const gem502InternalPlugin = makeCountTokensPlugin({
    gemini: async () => ({
      http: httpHead(502),
      outcome: {
        kind: 'error',
        source: 'upstream',
        error: { error: { code: 500, status: 'INTERNAL', message: 'gateway generated internal' } },
      },
    }),
  });
  const hGem502 = createTestHost();
  const cGem502 = hGem502.host.run(asEntry(createGeminiGenerateContentCountTokensHttpPipeline([gem502InternalPlugin])), {
    'http.url': 'https://gateway.test/v1beta/models/gemini-err:countTokens',
    'http.method': 'POST',
    'http.headers': [],
    'http.body': encoder.encode(JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] })),
    'serve.startedAt': Date.now(),
  }, { services });
  const aGem502 = await cGem502;
  expect(aGem502.http?.status).toBe(500);
  expect(JSON.parse(decoder.decode(aGem502.http!.body as Uint8Array))).toMatchObject({
    error: { code: 500, status: 'INTERNAL', message: 'gateway generated internal' },
  });
  await hGem502.host.read(aGem502.usage!);
  hGem502.host.discard(cGem502);
  hGem502.host.close();
  await hGem502.flushBackground();
  expect(hGem502.errors).toEqual([]);

  // 5. Response canary on parse + encode
  const canary = createResponseCanary(geminiGenerateContentCountTokensSpace);
  const terminal = canary.space.defineStage({
    name: 'test.terminal',
    request: { needs: { payload: required<GeminiGenerateContentCountTokensPayload>() } },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'geminiGenerateContentCountTokens'>>(),
      },
    },
    async execute() {
      return { http: httpHead(200), outcome: { kind: 'result', result: { totalTokens: 7 } } };
    },
  });
  const canaryPipeline = canary.space.compose('test.gemini-count-tokens.canary', {
    entry: {
      'http.url': required<string>(),
      'http.method': required<string>(),
      'http.body': required<Uint8Array | null>(),
      'serve.startedAt': required<number>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      [canary.key]: optional<symbol>(),
    },
    stages: [
      parseGeminiGenerateContentCountTokens,
      createEncodeJsonStage<'geminiGenerateContentCountTokens'>({
        name: 'geminiGenerateContentCountTokens.encode',
        encodeError: (error, http, aborted) => normalizeGeminiGenerateContentError(http, error, aborted),
      }),
      canary.inject,
    ],
    ending: terminal,
  });
  const hCanary = createTestHost();
  const cCanary = hCanary.host.run(asEntry(canaryPipeline), {
    'http.url': 'https://gateway.test/v1beta/models/gemini-2.5-pro:countTokens',
    'http.method': 'POST',
    'http.body': encoder.encode(JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'canary' }] }] })),
    'serve.startedAt': Date.now(),
  }, { services });
  const rCanary = await cCanary;
  expect(rCanary.http?.status).toBe(200);
  assertResponseCanary(rCanary, canary.token);
  hCanary.host.discard(cCanary);
  hCanary.host.close();
  await hCanary.flushBackground();
  expect(hCanary.errors).toEqual([]);

  // 6. Response canary contract tests for build-targets, target-failover, and prepare
  const throughCanary = createResponseCanary(geminiGenerateContentCountTokensSpace);
  const throughTerminal = throughCanary.space.defineStage({
    name: 'test.gem.through-terminal',
    request: {
      needs: {
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        payload: required<GeminiGenerateContentCountTokensPayload>(),
      },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'geminiGenerateContentCountTokens'>>(),
      },
    },
    async execute() {
      return { http: httpHead(200), outcome: { kind: 'result', result: { totalTokens: 13 } } };
    },
  });
  const throughPipeline = throughCanary.space.compose('test.gemini-count-tokens.through-canary', {
    entry: {
      requestedModel: required<string>(),
      candidates: required<readonly CandidateEntry[]>(),
      payload: required<GeminiGenerateContentCountTokensPayload>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'geminiGenerateContentCountTokens'>>(),
      candidate: required<SelectedCandidate>(),
    },
    stages: [
      throughCanary.assert,
      buildGeminiGenerateContentCountTokensTargets,
      createTargetFailoverStage<'geminiGenerateContentCountTokens'>({ name: 'test.gem.failover' }),
      prepareGeminiGenerateContentCountTokens,
      throughCanary.inject,
    ],
    ending: throughTerminal,
  });
  const sampleCandidate: CandidateEntry = {
    upstream: stubUpstreamSnapshot({ id: 'up_gem_c', kind: 'custom' }),
    model: stubUpstreamModelSnapshot({ id: 'gemini-2.5-pro', upstreamModelId: 'gemini-2.5-pro' }),
  };
  const hThrough = createTestHost();
  const cThrough = hThrough.host.run(asEntry(throughPipeline), {
    requestedModel: 'gemini-2.5-pro',
    candidates: [sampleCandidate],
    payload: { contents: [{ role: 'user', parts: [{ text: 'canary' }] }] },
  }, { services });
  const rThrough = await cThrough;
  expect(rThrough.http?.status).toBe(200);
  hThrough.host.discard(cThrough);
  hThrough.host.close();
  await hThrough.flushBackground();
  expect(hThrough.errors).toEqual([]);
});
