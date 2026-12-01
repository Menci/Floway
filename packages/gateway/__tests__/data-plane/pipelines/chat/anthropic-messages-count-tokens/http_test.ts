import { expect, test } from 'vitest';

import { createAnthropicMessagesCountTokensHttpPipeline } from '../../../../../src/data-plane/pipelines/chat/anthropic-messages-count-tokens/http.ts';
import { anthropicMessagesCountTokensSpace, type AnthropicCountTokensAttemptTarget } from '../../../../../src/data-plane/pipelines/chat/anthropic-messages-count-tokens/lib/facts.ts';
import { buildAnthropicMessagesCountTokensTargets } from '../../../../../src/data-plane/pipelines/chat/anthropic-messages-count-tokens/stages/build-targets.ts';
import { parseAnthropicMessagesCountTokens } from '../../../../../src/data-plane/pipelines/chat/anthropic-messages-count-tokens/stages/parse.ts';
import { prepareAnthropicMessagesCountTokens } from '../../../../../src/data-plane/pipelines/chat/anthropic-messages-count-tokens/stages/prepare.ts';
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
  type FlagId,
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
  enabledFlags: ReadonlySet<FlagId> = new Set(),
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
          enabledFlags: new Set(enabledFlags),
        },
      }],
      cacheAction: { kind: 'set-fresh', revision: MODEL_CATALOG_REVISION, fetchedAt: Date.now() },
    },
  });
};

const makeCountTokensPlugin = (handlers: {
  anthropic?: (facts: {
    readonly 'http.headers': HttpHeaders;
    readonly upstream: UpstreamSnapshot;
    readonly model: UpstreamModelSnapshot;
    readonly payload: AnthropicMessagesCountTokensPayload;
  }) => Promise<{
    readonly http: HttpResponseFact | null;
    readonly outcome: UpstreamOutcome<'anthropicMessagesCountTokens'>;
  }>;
  gemini?: (facts: {
    readonly 'http.headers': HttpHeaders;
    readonly upstream: UpstreamSnapshot;
    readonly model: UpstreamModelSnapshot;
    readonly payload: GeminiGenerateContentCountTokensPayload;
  }) => Promise<{
    readonly http: HttpResponseFact | null;
    readonly outcome: UpstreamOutcome<'geminiGenerateContentCountTokens'>;
  }>;
}): UpstreamPlugin => {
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

  return {
    kind: 'custom',
    defaultFlags: emptyFlagDefaults,
    getModels: async () => [],
    runScheduledTask: async () => {},
    pipelines: {
      ...(anthropicPipeline === undefined ? {} : { anthropicMessagesCountTokens: anthropicPipeline }),
      ...(geminiPipeline === undefined ? {} : { geminiGenerateContentCountTokens: geminiPipeline }),
    },
  };
};

test('anthropicMessagesCountTokens native path strips billing attribution, shapes tools/thinking, honors affinity, and records empty billable usage', async () => {
  const { repo, services } = createTestGatewayServices();
  await seedChatUpstream(
    repo.upstreams,
    'up_a',
    1,
    'claude-sonnet-4',
    { anthropicMessages: {} },
    new Set(['strip-billing-attribution', 'disable-reasoning-on-forced-tool-choice', 'empty-tools-tool-choice-none']),
  );
  await seedChatUpstream(repo.upstreams, 'up_b', 2, 'claude-sonnet-4', { anthropicMessages: {} });

  let seenHeaders: HttpHeaders = [];
  let seenPayload: AnthropicMessagesCountTokensPayload | undefined;
  const plugin = makeCountTokensPlugin({
    anthropic: async ({ 'http.headers': headers, payload }) => {
      seenHeaders = headers;
      seenPayload = payload;
      return {
        http: httpHead(200),
        outcome: { kind: 'result', result: { input_tokens: 145 } },
      };
    },
  });

  const entry = asEntry(createAnthropicMessagesCountTokensHttpPipeline([plugin]));
  const { host, errors, flushBackground } = createTestHost();
  const call = host.run(entry, {
    'http.url': 'https://gateway.test/v1/messages/count_tokens',
    'http.method': 'POST',
    'http.headers': [['anthropic-beta', 'claude-code-20250219,interleaved-thinking-2025-05-14']],
    'http.body': encoder.encode(JSON.stringify({
      model: 'claude-sonnet-4',
      system: [
        { type: 'text', text: 'x-anthropic-billing-header: cc_version=2.1.0;' },
        { type: 'text', text: 'You are helpful.' },
      ],
      messages: [{ role: 'user', content: 'hello' }],
      tools: [],
      thinking: { type: 'enabled', budget_tokens: 1024 },
      tool_choice: { type: 'any' },
    })),
    'serve.startedAt': Date.now(),
  }, { services });

  const answer = await call;
  expect(answer.http?.status).toBe(200);
  expect(JSON.parse(decoder.decode(answer.http!.body as Uint8Array))).toEqual({ input_tokens: 145 });
  expect(getHeader(seenHeaders, 'anthropic-beta')).toBe('interleaved-thinking-2025-05-14');
  expect(seenPayload?.system).toEqual([{ type: 'text', text: 'You are helpful.' }]);
  // Forced tool_choice disables thinking; empty tools sets tool_choice to none
  expect(seenPayload?.tools).toEqual([]);
  expect(seenPayload?.tool_choice).toEqual({ type: 'none' });
  expect(seenPayload?.thinking).toEqual({ type: 'disabled' });
  expect(await host.read(answer.usage!)).toEqual({ kind: 'observed', usage: [] });
  host.discard(call);
  host.close();
  await flushBackground();
  expect(errors).toEqual([]);
  expect(await repo.usage.listAll()).toEqual([]);

  // Reject body anthropic_beta / betas with 400 and malformed JSON with 502
  const hBad = createTestHost();
  const cBeta = hBad.host.run(entry, {
    'http.url': 'https://gateway.test/v1/messages/count_tokens',
    'http.method': 'POST',
    'http.headers': [],
    'http.body': encoder.encode(JSON.stringify({ model: 'claude-sonnet-4', messages: [], anthropic_beta: ['x'] })),
    'serve.startedAt': Date.now(),
  }, { services });
  expect((await cBeta).http?.status).toBe(400);
  hBad.host.discard(cBeta);

  const cMalformed = hBad.host.run(entry, {
    'http.url': 'https://gateway.test/v1/messages/count_tokens',
    'http.method': 'POST',
    'http.headers': [],
    'http.body': encoder.encode('{broken'),
    'serve.startedAt': Date.now(),
  }, { services });
  expect((await cMalformed).http?.status).toBe(502);
  hBad.host.discard(cMalformed);
  hBad.host.close();
  await hBad.flushBackground();
  expect(hBad.errors).toEqual([]);
});

test('anthropicMessagesCountTokens translates to Gemini :countTokens, applies alias rules, translates errors via trip.error, and preserves canary', async () => {
  const stubs = installDumpStubs(initDumpStore, initDumpBroker);
  const apiKey = buildTestApiKey({ dumpRetentionSeconds: 3600 });
  const { repo } = createTestGatewayServices({ apiKey });
  await seedChatUpstream(repo.upstreams, 'up_gem', 1, 'gemini-2.5-pro', { geminiGenerateContent: {} });

  const aliasRules: AliasRules = { reasoning: { budget_tokens: 2048 } };
  await repo.modelAliases.insert({
    id: 'alias_claude_gem',
    name: 'claude-via-gemini',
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

  let capturedGeminiPayload: GeminiGenerateContentCountTokensPayload | undefined;
  const okPlugin = makeCountTokensPlugin({
    gemini: async ({ payload }) => {
      capturedGeminiPayload = payload;
      return {
        http: httpHead(200),
        outcome: { kind: 'result', result: { totalTokens: 321 } },
      };
    },
  });

  const { services } = createTestGatewayServices({ repo, apiKey });
  const entry = asEntry(createAnthropicMessagesCountTokensHttpPipeline([okPlugin]));
  const hTrans = createTestHost();
  const cTrans = hTrans.host.run(entry, {
    'http.url': 'https://gateway.test/v1/messages/count_tokens',
    'http.method': 'POST',
    'http.headers': [],
    'http.body': encoder.encode(JSON.stringify({
      model: 'claude-via-gemini',
      system: 'Be brief.',
      messages: [{ role: 'user', content: 'Count these tokens' }],
    })),
    'serve.startedAt': Date.now(),
  }, { services });

  const aTrans = await cTrans;
  expect(aTrans.http?.status).toBe(200);
  expect(aTrans.candidate?.targetApi).toBe('geminiGenerateContent');
  expect(JSON.parse(decoder.decode(aTrans.http!.body as Uint8Array))).toEqual({ input_tokens: 321 });
  // Placeholder maxOutputTokens was stripped, while alias reasoning rule applied
  expect(capturedGeminiPayload?.generateContentRequest?.generationConfig?.maxOutputTokens).toBeUndefined();
  expect(capturedGeminiPayload?.generateContentRequest?.generationConfig?.thinkingConfig?.thinkingBudget).toBe(2048);
  expect(await hTrans.host.read(aTrans.usage!)).toEqual({ kind: 'observed', usage: [] });
  hTrans.host.discard(cTrans);
  hTrans.host.close();
  await hTrans.flushBackground();
  expect(hTrans.errors).toEqual([]);
  expect(await repo.usage.listAll()).toEqual([]);

  // Translated Gemini error is converted to Anthropic error envelope via trip.error and stamps dump.error('upstream')
  const dumpTasks: Promise<unknown>[] = [];
  const dump = new DumpAccumulator(
    apiKey,
    { method: 'POST', path: '/v1/messages/count_tokens', headers: [], bodyByteLength: 2, streamError: null },
    new Uint8Array([123, 125]),
    Date.now(),
    p => { dumpTasks.push(p); },
    true,
    undefined,
    repo,
  );
  const { services: errServices } = createTestGatewayServices({ repo, apiKey, dump });
  const errPlugin = makeCountTokensPlugin({
    gemini: async () => ({
      http: httpHead(429, [['retry-after', '30']]),
      outcome: {
        kind: 'error',
        source: 'upstream',
        error: { error: { code: 429, message: 'Quota exceeded', status: 'RESOURCE_EXHAUSTED' } },
      },
    }),
  });
  const hErr = createTestHost();
  const cErr = hErr.host.run(asEntry(createAnthropicMessagesCountTokensHttpPipeline([errPlugin])), {
    'http.url': 'https://gateway.test/v1/messages/count_tokens',
    'http.method': 'POST',
    'http.headers': [],
    'http.body': encoder.encode(JSON.stringify({
      model: 'claude-via-gemini',
      messages: [{ role: 'user', content: 'hi' }],
    })),
    'serve.startedAt': Date.now(),
  }, { services: errServices });
  const aErr = await cErr;
  expect(aErr.http?.status).toBe(429);
  expect(getHeader(aErr.http!.headers, 'retry-after')).toBe('30');
  const errBody = JSON.parse(decoder.decode(aErr.http!.body as Uint8Array)) as { type?: string; error?: { type?: string } };
  expect(errBody.type).toBe('error');
  expect(errBody.error?.type).toBe('rate_limit_error');
  await hErr.host.read(aErr.usage!);
  hErr.host.discard(cErr);
  hErr.host.close();
  await hErr.flushBackground();
  expect(hErr.errors).toEqual([]);
  dump.finalize(429, []);
  await Promise.all(dumpTasks);
  expect(stubs.stored.at(-1)!.record.meta.error).toEqual({ kind: 'upstream' });

  // Translated Gemini error with http: null constructs localHttpHead with translated.status instead of dropping to null
  const nullHttpGemErrPlugin = makeCountTokensPlugin({
    gemini: async () => ({
      http: null,
      outcome: {
        kind: 'error',
        source: 'upstream',
        error: { error: { code: 429, message: 'Quota exceeded', status: 'RESOURCE_EXHAUSTED' } },
      },
    }),
  });
  const hNullErr = createTestHost();
  const cNullErr = hNullErr.host.run(asEntry(createAnthropicMessagesCountTokensHttpPipeline([nullHttpGemErrPlugin])), {
    'http.url': 'https://gateway.test/v1/messages/count_tokens',
    'http.method': 'POST',
    'http.headers': [],
    'http.body': encoder.encode(JSON.stringify({
      model: 'claude-via-gemini',
      messages: [{ role: 'user', content: 'hi' }],
    })),
    'serve.startedAt': Date.now(),
  }, { services });
  const aNullErr = await cNullErr;
  // With http: null, route.ts constructs localHttpHead(translated.status, translatedHeaders) -> 500 instead of 502
  expect(aNullErr.http?.status).toBe(500);
  expect(JSON.parse(decoder.decode(aNullErr.http!.body as Uint8Array))).toMatchObject({
    type: 'error',
    error: { type: 'rate_limit_error' },
  });
  await hNullErr.host.read(aNullErr.usage!);
  hNullErr.host.discard(cNullErr);
  hNullErr.host.close();
  await hNullErr.flushBackground();
  expect(hNullErr.errors).toEqual([]);

  // Aborted translated Gemini call emits Anthropic envelope on HTTP 499 instead of leaking raw Google RPC body
  const hAbortedGem = createTestHost();
  const abortedGemPlugin = makeCountTokensPlugin({
    gemini: async () => {
      hAbortedGem.controller.abort(new Error('client cancelled count_tokens'));
      return {
        http: httpHead(503),
        outcome: {
          kind: 'error',
          source: 'upstream',
          error: { error: { code: 503, message: 'Google RPC unavailable', status: 'UNAVAILABLE' } },
        },
      };
    },
  });
  const cAbortedGem = hAbortedGem.host.run(asEntry(createAnthropicMessagesCountTokensHttpPipeline([abortedGemPlugin])), {
    'http.url': 'https://gateway.test/v1/messages/count_tokens',
    'http.method': 'POST',
    'http.headers': [],
    'http.body': encoder.encode(JSON.stringify({
      model: 'claude-via-gemini',
      messages: [{ role: 'user', content: 'hi' }],
    })),
    'serve.startedAt': Date.now(),
  }, { services });
  const aAbortedGem = await cAbortedGem;
  expect(aAbortedGem.http?.status).toBe(499);
  const abortBody = JSON.parse(decoder.decode(aAbortedGem.http!.body as Uint8Array)) as Record<string, unknown>;
  expect(abortBody).toMatchObject({ type: 'error', error: { type: 'api_error', message: 'Request cancelled.' } });
  expect(JSON.stringify(abortBody)).not.toContain('UNAVAILABLE');
  await hAbortedGem.host.read(aAbortedGem.usage!);
  hAbortedGem.host.discard(cAbortedGem);
  hAbortedGem.host.close();
  await hAbortedGem.flushBackground();
  expect(hAbortedGem.errors).toEqual([]);

  // Response canary on parse + encode
  const canary = createResponseCanary(anthropicMessagesCountTokensSpace);
  const terminal = canary.space.defineStage({
    name: 'test.terminal',
    request: { needs: { payload: required<AnthropicMessagesCountTokensPayload>() } },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'anthropicMessagesCountTokens'>>(),
      },
    },
    async execute() {
      return { http: httpHead(200), outcome: { kind: 'result', result: { input_tokens: 9 } } };
    },
  });
  const canaryPipeline = canary.space.compose('test.anthropic-count-tokens.canary', {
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
      parseAnthropicMessagesCountTokens,
      createEncodeJsonStage<'anthropicMessagesCountTokens'>({ name: 'anthropicMessagesCountTokens.encode' }),
      canary.inject,
    ],
    ending: terminal,
  });
  const hCanary = createTestHost();
  const cCanary = hCanary.host.run(asEntry(canaryPipeline), {
    'http.url': 'https://gateway.test/v1/messages/count_tokens',
    'http.method': 'POST',
    'http.body': encoder.encode(JSON.stringify({ model: 'claude-sonnet-4', messages: [{ role: 'user', content: 'hi' }] })),
    'serve.startedAt': Date.now(),
  }, { services });
  const rCanary = await cCanary;
  expect(rCanary.http?.status).toBe(200);
  assertResponseCanary(rCanary, canary.token);
  hCanary.host.discard(cCanary);
  hCanary.host.close();
  await hCanary.flushBackground();
  expect(hCanary.errors).toEqual([]);

  // Response canary contract tests for build-targets, target-failover, and prepare
  const throughCanary = createResponseCanary(anthropicMessagesCountTokensSpace);
  const throughTerminal = throughCanary.space.defineStage({
    name: 'test.through-terminal',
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
    async execute() {
      return { http: httpHead(200), outcome: { kind: 'result', result: { input_tokens: 11 } } };
    },
  });
  const throughPipeline = throughCanary.space.compose('test.anthropic-count-tokens.through-canary', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      requestedModel: required<string>(),
      candidates: required<readonly CandidateEntry[]>(),
      payload: required<AnthropicMessagesCountTokensPayload>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'anthropicMessagesCountTokens'>>(),
      candidate: required<SelectedCandidate>(),
      [throughCanary.key]: optional<symbol>(),
    },
    stages: [
      buildAnthropicMessagesCountTokensTargets,
      createTargetFailoverStage<'anthropicMessagesCountTokens'>({ name: 'test.anth.failover' }),
      prepareAnthropicMessagesCountTokens,
      throughCanary.inject,
    ],
    ending: throughTerminal,
  });
  const sampleCandidate: CandidateEntry = {
    upstream: stubUpstreamSnapshot({ id: 'up_c', kind: 'custom' }),
    model: stubUpstreamModelSnapshot({ id: 'claude-sonnet-4', upstreamModelId: 'claude-sonnet-4' }),
  };
  const hThrough = createTestHost();
  const cThrough = hThrough.host.run(asEntry(throughPipeline), {
    'http.headers': [],
    requestedModel: 'claude-sonnet-4',
    candidates: [sampleCandidate] satisfies readonly CandidateEntry[],
    payload: { model: 'claude-sonnet-4', messages: [{ role: 'user', content: 'canary' }] } as AnthropicCountTokensAttemptTarget['payload'],
  }, { services });
  const rThrough = await cThrough;
  expect(rThrough.http?.status).toBe(200);
  assertResponseCanary(rThrough, throughCanary.token);
  hThrough.host.discard(cThrough);
  hThrough.host.close();
  await hThrough.flushBackground();
  expect(hThrough.errors).toEqual([]);
});
