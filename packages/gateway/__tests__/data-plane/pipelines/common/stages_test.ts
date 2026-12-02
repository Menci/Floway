import { describe, expect, it, vi } from 'vitest';

import type { ModelCandidate } from '../../../../src/data-plane/models/resolution.ts';
import {
  gatewayBaseFacts,
  gatewayOperationFacts,
  type GatewayAuth,
  type SelectedCandidate,
  type UsageEntry,
} from '../../../../src/data-plane/pipelines/common/facts.ts';
import { allowsBody } from '../../../../src/data-plane/pipelines/common/lib/allows-body.ts';
import { parseJsonBytes } from '../../../../src/data-plane/pipelines/common/lib/body-reader.ts';
import { panicResponse, renderProtocolError } from '../../../../src/data-plane/pipelines/common/lib/errors.ts';
import { createExternalImageFetcher } from '../../../../src/data-plane/pipelines/common/lib/external-image-fetcher.ts';
import { mergeForwardedHttpHeaders } from '../../../../src/data-plane/pipelines/common/lib/headers.ts';
import { encodeSseByteStream, serializeSseFrame } from '../../../../src/data-plane/pipelines/common/lib/sse.ts';
import {
  normalizeOpenAIChatCompletionsUsageEvent,
  normalizeOpenAIResponsesUsageEvent,
  shouldFoldExclusiveCacheTokens,
  telemetryModelIdentity,
} from '../../../../src/data-plane/pipelines/common/lib/usage.ts';
import {
  createGatewayServices,
  createSubRequestServices,
  type GatewayServices,
} from '../../../../src/data-plane/pipelines/common/services.ts';
import { createFailoverStage } from '../../../../src/data-plane/pipelines/common/stages/failover.ts';
import { createMeasurePerformanceStage } from '../../../../src/data-plane/pipelines/common/stages/measure-performance.ts';
import {
  createProviderDispatchStage,
  providerTargetsForOperation,
} from '../../../../src/data-plane/pipelines/common/stages/provider-dispatch.ts';
import { recordUsageStage } from '../../../../src/data-plane/pipelines/common/stages/record-usage.ts';
import { createResolveCandidatesStage } from '../../../../src/data-plane/pipelines/common/stages/resolve-candidates.ts';
import { stripAuthHeadersStage } from '../../../../src/data-plane/pipelines/common/stages/strip-auth-headers.ts';
import { DumpAccumulator } from '../../../../src/dump/accumulator.ts';
import { initDumpBroker, initDumpStore } from '../../../../src/dump/registry.ts';
import type { ApiKey, User } from '../../../../src/repo/types.ts';
import { flagDefaultsForKind } from '../../../../src/upstreams/plugins.ts';
import { installDumpStubs } from '../../../dump/test-fixtures.ts';
import { InMemoryRepo } from '../../../repo/memory.ts';
import type { HttpHeaders, HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import {
  asEntry,
  createHostScope,
  optional,
  required,
  type Deferred,
  type ManagedStream,
} from '@floway-dev/pipeline';
import {
  splitInclusiveInputTokens,
  sseCommentFrame,
  sseFrame,
  sseRawFrame,
  type ProtocolStreamError,
} from '@floway-dev/protocols/common';
import type { OpenAIChatCompletionsStreamEvent } from '@floway-dev/protocols/openai-chat-completions';
import type { OpenAIResponsesStreamEventEx } from '@floway-dev/protocols/openai-responses';
import {
  toUpstreamSnapshot,
  upstreamEntrySlots,
  upstreamExitSlots,
  upstreamOperationFacts,
  type UpstreamKind,
  type UpstreamModel,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamPlugin,
  type UpstreamRecord,
} from '@floway-dev/upstream';

const buildCustomUpstreamRecord = (overrides: Partial<UpstreamRecord> = {}): UpstreamRecord => ({
  id: 'up-default',
  kind: 'custom',
  name: 'Custom',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  config: { baseUrl: 'https://custom.test', apiKey: '', endpoints: {}, ingressHeadersRules: [] },
  state: null,
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
  ...overrides,
});

const SERVER_SECRET = 'ab'.repeat(32);

const makeAuth = async (repo: InMemoryRepo): Promise<GatewayAuth> => {
  const user: User = (await repo.users.getById(1))!;
  const apiKey: ApiKey = {
    id: 'key_test_1',
    userId: user.id,
    name: 'test-key',
    key: 'sk-test-key',
    serverSecret: SERVER_SECRET,
    createdAt: '2026-01-01T00:00:00.000Z',
    upstreamIds: null,
    randomizeUpstreams: false,
    deletedAt: null,
    dumpRetentionSeconds: null,
    openaiResponsesRetentionSeconds: 0,
  };
  await repo.apiKeys.save(apiKey);
  return { apiKey, user };
};

const makeCandidate = (id: string, kind: UpstreamKind = 'custom', modelId = 'gpt-4o'): ModelCandidate => ({
  upstream: toUpstreamSnapshot(buildCustomUpstreamRecord({ id, kind, name: id })),
  model: {
    id: modelId,
    upstreamModelId: modelId,
    limits: {},
    kind: 'chat',
    endpoints: { openaiChatCompletions: {} },
    opaqueBlobCompatibilityScope: { bindToUpstream: true },
    enabledFlags: [],
  },
});

const emptyPlugins = {} as Readonly<Record<UpstreamKind, UpstreamPlugin>>;

const makeServices = (repo: InMemoryRepo, overrides: Partial<GatewayServices> = {}): GatewayServices => ({
  ...createGatewayServices({
    repo,
    runtimeLocation: 'TEST',
    plugins: emptyPlugins,
    serverSecret: SERVER_SECRET,
    fetcher: async () => async () => new Response('ok'),
    unwrappedFetcher: async () => async () => new Response('ok'),
  }),
  ...overrides,
});

const makeChatPayload = (): UpstreamPayload<'openaiChatCompletions'> => ({
  model: 'gpt-4o',
  messages: [{ role: 'user', content: 'hi' }],
});

const makeChatChunk = (content: string, finishReason: string | null = null): OpenAIChatCompletionsStreamEvent => ({
  id: 'chatcmpl-1',
  object: 'chat.completion.chunk',
  created: 1,
  model: 'gpt-4o',
  choices: [{ index: 0, delta: { content }, finish_reason: finishReason }],
});

describe('stripAuthHeadersStage & resolveCandidatesStage', () => {
  it('strips Floway auth headers case-insensitively while preserving other headers', async () => {
    const repo = new InMemoryRepo();
    const space = gatewayBaseFacts;
    let seenHeaders: HttpHeaders = [];
    const terminal = space.defineStage({
      name: 'capture',
      request: { needs: { 'http.headers': required<HttpHeaders>() } },
      return: { provides: { http: required<HttpResponseFact | null>() } },
      execute: async facts => {
        seenHeaders = facts['http.headers'];
        return { http: null };
      },
    });
    const entry = asEntry(space.compose('test-strip', {
      entry: { 'http.headers': required<HttpHeaders>() },
      exit: { http: required<HttpResponseFact | null>() },
      stages: [stripAuthHeadersStage],
      ending: terminal,
    }));

    const waitUntilWork: Promise<unknown>[] = [];
    const host = createHostScope({ signal: new AbortController().signal, waitUntil: p => { waitUntilWork.push(p); } });
    const call = host.run(entry, {
      'http.headers': [
        ['Authorization', 'Bearer sk-secret'],
        ['x-api-key', 'key'],
        ['X-Goog-Api-Key', 'goog'],
        ['X-Floway-Session', 'sess'],
        ['x-custom-trace', 'keep-me'],
      ],
    }, { services: makeServices(repo) });
    await call;
    host.discard(call);
    host.close();
    await Promise.all(waitUntilWork);

    expect(seenHeaders).toEqual([['x-custom-trace', 'keep-me']]);
  });

  it('resolves candidates cleanly from repo without hidden side effects', async () => {
    const repo = new InMemoryRepo();
    const auth = await makeAuth(repo);
    const model: UpstreamModel = {
      id: 'm1',
      upstreamModelId: 'm1',
      limits: {},
      kind: 'chat',
      endpoints: { openaiChatCompletions: {} },
      opaqueBlobCompatibilityScope: { bindToUpstream: true },
      enabledFlags: [],
    };
    await repo.upstreams.insert({
      upstream: buildCustomUpstreamRecord({ id: 'up-resolve' }),
      modelsWrite: {
        models: [{ model, source: 'auto' }],
        cacheAction: { kind: 'set-fresh', revision: 1, fetchedAt: Date.now() },
      },
    });

    let observed: { candidates: readonly ModelCandidate[]; sawModel: boolean } | undefined;
    const terminal = gatewayBaseFacts.defineStage({
      name: 'sink',
      request: {
        needs: {
          candidates: required<readonly ModelCandidate[]>(),
          sawModel: required<boolean>(),
        },
      },
      return: { provides: { http: required<HttpResponseFact | null>() } },
      execute: async facts => {
        observed = { candidates: facts.candidates, sawModel: facts.sawModel };
        return { http: null };
      },
    });
    const entry = asEntry(gatewayBaseFacts.compose('test-resolve', {
      entry: { auth: required<GatewayAuth>(), requestedModel: required<string>() },
      exit: { http: required<HttpResponseFact | null>() },
      stages: [createResolveCandidatesStage({ kind: 'chat' })],
      ending: terminal,
    }));

    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    const call = host.run(entry, { auth, requestedModel: 'm1' }, { services: makeServices(repo) });
    await call;
    host.discard(call);
    host.close();

    expect(observed?.sawModel).toBe(true);
    expect(observed?.candidates).toHaveLength(1);
    expect(observed?.candidates[0]?.upstream.id).toBe('up-resolve');
  });
});

describe('providerDispatchStage', () => {
  it('assembles cleanly with both empty {} and populated plugin target maps', async () => {
    const repo = new InMemoryRepo();
    const space = gatewayOperationFacts<'openaiChatCompletions'>();

    const makeEgress = (plugins: Readonly<Partial<Record<UpstreamKind, UpstreamPlugin>>>) =>
      asEntry(space.compose('egress', {
        entry: {
          'http.headers': required<HttpHeaders>(),
          candidate: required<ModelCandidate>(),
          payload: required<UpstreamPayload<'openaiChatCompletions'>>(),
        },
        exit: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
          usageModelKey: optional<string>(),
        },
        stages: [],
        ending: createProviderDispatchStage<'openaiChatCompletions'>(),
        targets: providerTargetsForOperation(plugins, 'openaiChatCompletions'),
      }));

    // Empty `{}` plugin map assembles and returns a local 400 error.
    const emptyEntry = makeEgress({});
    const host1 = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    const call1 = host1.run(emptyEntry, {
      'http.headers': [],
      candidate: makeCandidate('up-missing', 'custom'),
      payload: makeChatPayload(),
    }, { services: makeServices(repo) });
    const ans1 = await call1;
    expect(ans1.http).toBeNull();
    expect(ans1.outcome).toMatchObject({ kind: 'error', error: { source: 'local', status: 400 } });
    host1.discard(call1);
    host1.close();

    // Populated plugin map routes to the matching provider and preserves usageModelKey.
    const upSpace = upstreamOperationFacts<'openaiChatCompletions'>();
    const fakeUpstreamPipeline = upSpace.compose('custom-chat', {
      entry: upstreamEntrySlots<'openaiChatCompletions'>(),
      exit: upstreamExitSlots<'openaiChatCompletions'>(),
      stages: [],
      ending: upSpace.defineStage({
        name: 'stub-provider',
        request: { needs: upstreamEntrySlots<'openaiChatCompletions'>() },
        return: { provides: upstreamExitSlots<'openaiChatCompletions'>() },
        execute: async facts => ({
          http: { status: 200, headers: [], body: null, startedAt: performance.now() },
          outcome: {
            kind: 'result',
            value: {
              id: 'resp-1',
              object: 'chat.completion',
              created: 1,
              model: facts.model.id,
              choices: [],
            },
          },
          usageModelKey: 'remapped-gpt-4o',
        }),
      }),
    });

    const populatedEntry = makeEgress({
      custom: {
        kind: 'custom',
        defaultFlags: flagDefaultsForKind('custom'),
        pipelines: { openaiChatCompletions: fakeUpstreamPipeline },
        getModels: async () => [],
      },
    });
    const host2 = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    const call2 = host2.run(populatedEntry, {
      'http.headers': [],
      candidate: makeCandidate('up-ok', 'custom'),
      payload: makeChatPayload(),
    }, { services: makeServices(repo) });
    const ans2 = await call2;
    expect(ans2.outcome.kind).toBe('result');
    expect(ans2.usageModelKey).toBe('remapped-gpt-4o');
    host2.discard(call2);
    host2.close();
  });
});

describe('createFailoverStage + recordUsageStage', () => {
  it('aborts and discards losing candidate (including its deferred usage), prefers earliest Retry-After on exhaustion, and persists losing observed usage', async () => {
    const repo = new InMemoryRepo();
    const auth = await makeAuth(repo);
    const space = gatewayOperationFacts<'openaiChatCompletions'>();

    const abortedCandidates: string[] = [];
    const attemptStage = space.defineStage({
      name: 'attempt',
      request: { needs: { candidate: required<ModelCandidate>() } },
      return: {
        provides: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
          usage: required<Deferred<readonly UsageEntry[]>>(),
        },
      },
      execute: async (facts, scope) => {
        const id = facts.candidate.upstream.id;
        scope.signal.addEventListener('abort', () => { abortedCandidates.push(id); }, { once: true });

        if (id === 'up-1') {
          // Losing candidate with observed billable usage that must still persist
          // even after failover invokes `scope.abort(call).discard()`.
          const usage = scope.createDeferred<readonly UsageEntry[]>(async () => [{
            modelIdentity: telemetryModelIdentity(facts.candidate),
            billableUsage: { input: 100, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, output: 10 },
          }]);
          return {
            http: { status: 429, headers: [['retry-after', '30']], body: null, startedAt: performance.now() },
            outcome: { kind: 'error', error: { source: 'upstream', status: 429, body: { error: { message: 'slow' } } } },
            usage,
          };
        }

        if (id === 'up-2') {
          const usage = scope.createDeferred<readonly UsageEntry[]>(async () => []);
          return {
            http: { status: 429, headers: [['retry-after', '5']], body: null, startedAt: performance.now() },
            outcome: { kind: 'error', error: { source: 'upstream', status: 429, body: { error: { message: 'faster-retry' } } } },
            usage,
          };
        }

        const stream = scope.createStream<OpenAIChatCompletionsStreamEvent, ProtocolStreamError<HttpStreamError>>(async function* () {
          yield { ok: true, value: makeChatChunk('hello', 'stop') };
        });
        const usage = scope.createDeferred<readonly UsageEntry[]>(async () => [{
          modelIdentity: telemetryModelIdentity(facts.candidate),
          billableUsage: { input: 50, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, output: 20 },
        }]);
        return {
          http: { status: 200, headers: [], body: null, startedAt: performance.now() },
          outcome: { kind: 'stream', stream },
          usage,
        };
      },
    });

    const entry = asEntry(space.compose('failover-with-usage', {
      entry: {
        auth: required<GatewayAuth>(),
        candidates: required<readonly ModelCandidate[]>(),
        sawModel: required<boolean>(),
        requestedModel: required<string>(),
      },
      exit: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
        selectedCandidate: optional<SelectedCandidate>(),
        usage: optional<Deferred<readonly UsageEntry[]>>(),
      },
      stages: [createFailoverStage<'openaiChatCompletions'>(), recordUsageStage],
      ending: attemptStage,
    }));

    const background: Promise<unknown>[] = [];
    const host = createHostScope({ signal: new AbortController().signal, waitUntil: p => { background.push(p); } });

    // Case 1: up-1 fails (429), up-2 fails (429), up-3 succeeds.
    const callWin = host.run(entry, {
      auth,
      candidates: [makeCandidate('up-1'), makeCandidate('up-2'), makeCandidate('up-3')],
      sawModel: true,
      requestedModel: 'gpt-4o',
    }, { services: makeServices(repo) });
    const ansWin = await callWin;
    expect(ansWin.outcome.kind).toBe('stream');
    expect(ansWin.selectedCandidate?.upstream.id).toBe('up-3');
    expect(abortedCandidates).toEqual(['up-1', 'up-2']);

    if (ansWin.outcome.kind === 'stream') {
      const cursor = host.read(ansWin.outcome.stream);
      const chunks: OpenAIChatCompletionsStreamEvent[] = [];
      for await (const item of cursor) {
        if (item.ok) chunks.push(item.value);
      }
      expect(chunks).toHaveLength(1);
    }
    const winUsage = await host.read(ansWin.usage!);
    expect(winUsage).toHaveLength(1);
    host.discard(callWin);

    // Case 2: exhaustion selects up-2 (Retry-After: 5 < 30).
    const callExhaust = host.run(entry, {
      auth,
      candidates: [makeCandidate('up-1'), makeCandidate('up-2')],
      sawModel: true,
      requestedModel: 'gpt-4o',
    }, { services: makeServices(repo) });
    const ansExhaust = await callExhaust;
    expect(ansExhaust.outcome).toMatchObject({ kind: 'error', error: { body: { error: { message: 'faster-retry' } } } });
    expect(ansExhaust.selectedCandidate?.upstream.id).toBe('up-2');
    host.discard(callExhaust);

    // Case 3: empty candidates returns local 404.
    const callEmpty = host.run(entry, {
      auth,
      candidates: [],
      sawModel: false,
      requestedModel: 'missing-model',
    }, { services: makeServices(repo) });
    const ansEmpty = await callEmpty;
    expect(ansEmpty.outcome).toMatchObject({ kind: 'error', error: { source: 'local', status: 404 } });
    expect(ansEmpty.selectedCandidate).toBeUndefined();
    expect(ansEmpty.usage).toBeUndefined();
    host.discard(callEmpty);

    host.close();
    await Promise.all(background);

    // Verify BOTH losing up-1 (2x) and winning up-3 recorded usage, while empty up-2 wrote nothing.
    const recorded = await repo.usage.listAll();
    expect(recorded.filter(r => r.upstream === 'up-1').length).toBeGreaterThanOrEqual(1);
    expect(recorded.filter(r => r.upstream === 'up-3')).toHaveLength(1);
    expect(recorded.filter(r => r.upstream === 'up-2')).toHaveLength(0);
  });

  it('records request-only entry for billableUsage: null and skips scheduling failover when already aborted', async () => {
    const repo = new InMemoryRepo();
    const auth = await makeAuth(repo);
    const space = gatewayOperationFacts<'openaiChatCompletions'>();

    const executed: string[] = [];
    const terminal = space.defineStage({
      name: 'terminal',
      request: { needs: { candidate: required<ModelCandidate>() } },
      return: {
        provides: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
          usage: required<Deferred<readonly UsageEntry[]>>(),
        },
      },
      execute: async (facts, scope) => {
        executed.push(facts.candidate.upstream.id);
        return {
          http: { status: 200, headers: [], body: null, startedAt: performance.now() },
          outcome: {
            kind: 'result',
            value: { id: 'r1', object: 'chat.completion', created: 1, model: 'gpt-4o', choices: [] },
          },
          usage: scope.createDeferred(async () => [{
            modelIdentity: telemetryModelIdentity(facts.candidate),
            billableUsage: null,
          }]),
        };
      },
    });

    const entry = asEntry(space.compose('req-only-usage', {
      entry: {
        auth: required<GatewayAuth>(),
        candidates: required<readonly ModelCandidate[]>(),
        sawModel: required<boolean>(),
        requestedModel: required<string>(),
      },
      exit: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
        selectedCandidate: optional<SelectedCandidate>(),
        usage: optional<Deferred<readonly UsageEntry[]>>(),
      },
      stages: [createFailoverStage<'openaiChatCompletions'>(), recordUsageStage],
      ending: terminal,
    }));

    const background: Promise<unknown>[] = [];
    const host = createHostScope({ signal: new AbortController().signal, waitUntil: p => { background.push(p); } });
    const call = host.run(entry, {
      auth,
      candidates: [makeCandidate('up-no-tokens')],
      sawModel: true,
      requestedModel: 'gpt-4o',
    }, { services: makeServices(repo) });
    await call;
    host.discard(call);
    host.close();
    await Promise.all(background);

    const rows = await repo.usage.listAll();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ upstream: 'up-no-tokens', requests: 1, metrics: [] });

    // Pre-aborted signal schedules zero candidates.
    executed.length = 0;
    const abortedController = new AbortController();
    abortedController.abort('gone');
    const abortedHost = createHostScope({ signal: abortedController.signal, waitUntil: () => {} });
    const abortedCall = abortedHost.run(entry, {
      auth,
      candidates: [makeCandidate('up-never')],
      sawModel: true,
      requestedModel: 'gpt-4o',
    }, { services: makeServices(repo) });
    const abortedAns = await abortedCall;
    expect(executed).toEqual([]);
    expect(abortedAns.outcome).toMatchObject({ kind: 'error', error: { source: 'local', status: 499 } });
    abortedHost.discard(abortedCall);
    abortedHost.close();
  });
});

describe('createMeasurePerformanceStage', () => {
  it('records TTFT/TPOT on streaming success, honors already-observed terminal completion/in-band error before teardown abort, excludes aborted/local errors, and records upstream errors', async () => {
    const repo = new InMemoryRepo();
    const auth = await makeAuth(repo);
    const sampleSpy = vi.spyOn(repo.performance, 'recordSample');
    const zeroErrSpy = vi.spyOn(repo.performance, 'recordZeroOutputError');
    const neutralSpy = vi.spyOn(repo.performance, 'recordNeutral');

    const space = gatewayOperationFacts<'openaiChatCompletions'>();

    type Scenario = 'stream-ok' | 'terminal-then-abort' | 'inband-error-then-abort' | 'abort-mid-stream' | 'local-error' | 'upstream-error' | 'scalar-result';
    let scenario: Scenario = 'stream-ok';
    let abortHost: (() => void) | undefined;

    const producer = space.defineStage({
      name: 'stub',
      request: { needs: { candidate: required<ModelCandidate>() } },
      return: {
        provides: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
          usage: required<Deferred<readonly UsageEntry[]>>(),
        },
      },
      execute: async (facts, scope) => {
        const identity = telemetryModelIdentity(facts.candidate);
        if (scenario === 'local-error') {
          return {
            http: null,
            outcome: { kind: 'error', error: { source: 'local', status: 400, body: { error: { message: 'bad' } } } },
            usage: scope.createDeferred(async () => []),
          };
        }
        if (scenario === 'upstream-error') {
          return {
            http: { status: 500, headers: [], body: null, startedAt: performance.now() },
            outcome: { kind: 'error', error: { source: 'upstream', status: 500, body: { error: { message: 'boom' } } } },
            usage: scope.createDeferred(async () => []),
          };
        }
        if (scenario === 'scalar-result') {
          return {
            http: { status: 200, headers: [], body: null, startedAt: performance.now() },
            outcome: { kind: 'result', value: { id: 'r', object: 'chat.completion', created: 1, model: 'gpt-4o', choices: [] } },
            usage: scope.createDeferred(async () => []),
          };
        }

        let resolveUsage!: (entries: readonly UsageEntry[]) => void;
        const usagePromise = new Promise<readonly UsageEntry[]>(resolve => { resolveUsage = resolve; });
        const stream = scope.createStream<OpenAIChatCompletionsStreamEvent, ProtocolStreamError<HttpStreamError>>(async function* () {
          try {
            if (scenario === 'stream-ok') {
              yield { ok: true, value: makeChatChunk('hello', null) };
              yield { ok: true, value: makeChatChunk(' world', 'stop') };
              resolveUsage([{ modelIdentity: identity, billableUsage: { input: 10, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, output: 11 } }]);
              return;
            }
            if (scenario === 'terminal-then-abort') {
              yield { ok: true, value: makeChatChunk('done', 'stop') };
              abortHost?.();
              yield { ok: false, error: { kind: 'transport', cause: 'teardown', message: 'teardown' } };
              resolveUsage([{ modelIdentity: identity, billableUsage: { input: 10, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, output: 5 } }]);
              return;
            }
            if (scenario === 'inband-error-then-abort') {
              yield { ok: true, value: makeChatChunk('partial', 'content_filter') };
              abortHost?.();
              resolveUsage([{ modelIdentity: identity, billableUsage: { input: 10, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, output: 3 } }]);
              return;
            }
            // abort-mid-stream before terminal completion
            yield { ok: true, value: makeChatChunk('partial', null) };
            abortHost?.();
            yield { ok: false, error: { kind: 'transport', cause: 'cancelled', message: 'cancelled' } };
            resolveUsage([]);
          } finally {
            resolveUsage([]);
          }
        });

        return {
          http: { status: 200, headers: [], body: null, startedAt: performance.now() - 25 },
          outcome: { kind: 'stream', stream },
          usage: scope.createDeferred(async () => await usagePromise),
        };
      },
    });

    const entry = asEntry(space.compose('perf-test', {
      entry: { auth: required<GatewayAuth>(), candidate: required<ModelCandidate>() },
      exit: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
        usage: required<Deferred<readonly UsageEntry[]>>(),
      },
      stages: [
        createMeasurePerformanceStage<'openaiChatCompletions'>({
          operation: 'chat',
          isFirstOutputToken: chunk => Boolean(chunk.choices[0]?.delta?.content),
          isTerminalComplete: chunk => chunk.choices[0]?.finish_reason === 'stop',
          isInBandError: chunk => chunk.choices[0]?.finish_reason === 'content_filter',
        }),
      ],
      ending: producer,
    }));

    const runScenario = async (nextScenario: Scenario) => {
      scenario = nextScenario;
      const controller = new AbortController();
      abortHost = () => controller.abort('teardown');
      const background: Promise<unknown>[] = [];
      const host = createHostScope({ signal: controller.signal, waitUntil: p => { background.push(p); } });
      const call = host.run(entry, { auth, candidate: makeCandidate('up-perf') }, { services: makeServices(repo) });
      const ans = await call;
      if (ans.outcome.kind === 'stream') {
        const cursor = host.read(ans.outcome.stream);
        for await (const item of cursor) {
          if (!item.ok) break;
        }
      }
      host.discard(call);
      host.close();
      await Promise.all(background);
    };

    await runScenario('stream-ok');
    expect(sampleSpy).toHaveBeenCalledTimes(1);
    expect(sampleSpy.mock.calls[0]?.[0]).toMatchObject({ success: true });
    expect(sampleSpy.mock.calls[0]?.[0]?.tpotUs).toBeTypeOf('number');

    await runScenario('terminal-then-abort');
    expect(sampleSpy).toHaveBeenCalledTimes(2);
    expect(sampleSpy.mock.calls[1]?.[0]).toMatchObject({ success: true });

    await runScenario('inband-error-then-abort');
    expect(sampleSpy).toHaveBeenCalledTimes(3);
    expect(sampleSpy.mock.calls[2]?.[0]).toMatchObject({ success: false });

    const beforeAbort = { s: sampleSpy.mock.calls.length, z: zeroErrSpy.mock.calls.length, n: neutralSpy.mock.calls.length };
    await runScenario('abort-mid-stream');
    expect(sampleSpy).toHaveBeenCalledTimes(beforeAbort.s);
    expect(zeroErrSpy).toHaveBeenCalledTimes(beforeAbort.z);
    expect(neutralSpy).toHaveBeenCalledTimes(beforeAbort.n);

    await runScenario('local-error');
    expect(zeroErrSpy).toHaveBeenCalledTimes(beforeAbort.z);

    await runScenario('upstream-error');
    expect(zeroErrSpy).toHaveBeenCalledTimes(beforeAbort.z + 1);

    await runScenario('scalar-result');
    expect(neutralSpy).toHaveBeenCalledTimes(beforeAbort.n + 1);
  });
});

describe('lib/sse.ts, lib/usage.ts, lib/errors.ts, createSubRequestServices, externalImageFetcher', () => {
  it('emits required keepAlive ticks with single pending pull, handles terminal Err and mid-stream onPanic cleanly', async () => {
    const repo = new InMemoryRepo();
    installDumpStubs(initDumpStore, initDumpBroker);
    const auth = await makeAuth(repo);
    const dump = new DumpAccumulator(
      { ...auth.apiKey, dumpRetentionSeconds: 3600 },
      { method: 'POST', path: '/v1/messages', headers: [], bodyByteLength: 2, streamError: null },
      new Uint8Array([123, 125]),
      Date.now(),
      repo,
    );

    const space = gatewayBaseFacts;
    let pulls = 0;

    const encodeStage = space.defineStage({
      name: 'encode-sse',
      request: {},
      return: { provides: { http: required<HttpResponseFact | null>() } },
      execute: async (_facts, scope) => {
        const inner = scope.createStream<string, string>(async function* () {
          pulls += 1;
          await new Promise(resolve => setTimeout(resolve, 45));
          yield { ok: true, value: 'hello' };
          pulls += 1;
          yield { ok: false, error: 'upstream_err' };
        });
        const body = scope.wrapStream(inner, (src, producer) => encodeSseByteStream(producer.read(src), producer, {
          keepAlive: sseCommentFrame('keepalive'),
          keepAliveIntervalMs: 15,
          encode: value => [serializeSseFrame(sseFrame(value))],
          onError: err => [serializeSseFrame(sseFrame(err, 'error'))],
        }));
        return {
          http: { status: 200, headers: [['content-type', 'text/event-stream']], body, startedAt: performance.now() },
        };
      },
    });

    const entry = asEntry(space.compose('sse-test', {
      entry: {},
      exit: { http: required<HttpResponseFact | null>() },
      stages: [],
      ending: encodeStage,
    }));

    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    const call = host.run(entry, {}, { services: makeServices(repo, { dump }) });
    const ans = await call;
    const chunks: string[] = [];
    const cursor = host.read(ans.http!.body as ManagedStream<Uint8Array, HttpStreamError>);
    for await (const item of cursor) {
      if (item.ok) chunks.push(new TextDecoder().decode(item.value));
    }
    host.discard(call);
    host.close();

    expect(chunks.filter(c => c === ': keepalive\n\n').length).toBeGreaterThanOrEqual(2);
    expect(chunks).toContain('data: hello\n\n');
    expect(chunks).toContain('event: error\ndata: upstream_err\n\n');
    expect(pulls).toBe(2);

    // Mid-stream panic renders onPanic frame when not aborted and discards source cleanly.
    const panicStage = space.defineStage({
      name: 'encode-sse-panic',
      request: {},
      return: { provides: { http: required<HttpResponseFact | null>() } },
      execute: async (_facts, scope) => {
        const inner = scope.createStream<string, never>(async function* () {
          yield { ok: true, value: 'first' };
          throw new Error('live stream boom');
        });
        const body = scope.wrapStream(inner, (src, producer) => encodeSseByteStream(producer.read(src), producer, {
          keepAlive: sseRawFrame('\n\n'),
          encode: value => [serializeSseFrame(sseFrame(value))],
          onError: () => [],
          onPanic: panic => [serializeSseFrame(sseFrame(JSON.stringify({ error: (panic as Error).message }), 'error'))],
        }));
        return {
          http: { status: 200, headers: [], body, startedAt: performance.now() },
        };
      },
    });
    const panicEntry = asEntry(space.compose('sse-panic-test', {
      entry: {},
      exit: { http: required<HttpResponseFact | null>() },
      stages: [],
      ending: panicStage,
    }));
    const host2 = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    const call2 = host2.run(panicEntry, {}, { services: makeServices(repo, { dump }) });
    const ans2 = await call2;
    const panicChunks: string[] = [];
    for await (const item of host2.read(ans2.http!.body as ManagedStream<Uint8Array, HttpStreamError>)) {
      if (item.ok) panicChunks.push(new TextDecoder().decode(item.value));
    }
    host2.discard(call2);
    host2.close();
    expect(panicChunks).toEqual(['data: first\n\n', 'event: error\ndata: {"error":"live stream boom"}\n\n']);

    // In-flight cursor.next() panic after abort reaches waitUntil via scope.detach rather than being swallowed.
    const lateAbortPanic = new Error('sse pull boom after abort');
    let releasePull!: () => void;
    let pullEntered!: () => void;
    const pullEnteredPromise = new Promise<void>(resolve => { pullEntered = resolve; });
    const abortPanicStage = space.defineStage({
      name: 'encode-sse-abort-panic',
      request: {},
      return: { provides: { http: required<HttpResponseFact | null>() } },
      execute: async (_facts, scope) => {
        const inner = scope.createStream<string, never>(async function* () {
          yield { ok: true, value: 'before-abort' };
          pullEntered();
          await new Promise<void>(resolve => { releasePull = resolve; });
          throw lateAbortPanic;
        });
        const body = scope.wrapStream(inner, (src, producer) => encodeSseByteStream(producer.read(src), producer, {
          keepAlive: sseCommentFrame('keepalive'),
          keepAliveIntervalMs: 500,
          encode: value => [serializeSseFrame(sseFrame(value))],
          onError: () => [],
        }));
        return {
          http: { status: 200, headers: [], body, startedAt: performance.now() },
        };
      },
    });
    const abortPanicEntry = asEntry(space.compose('sse-abort-panic-test', {
      entry: {},
      exit: { http: required<HttpResponseFact | null>() },
      stages: [],
      ending: abortPanicStage,
    }));
    const abortCtrl = new AbortController();
    const waitUntilWork: Promise<unknown>[] = [];
    const host3 = createHostScope({
      signal: abortCtrl.signal,
      waitUntil: p => {
        p.catch(() => undefined);
        waitUntilWork.push(p);
      },
    });
    const call3 = host3.run(abortPanicEntry, {}, { services: makeServices(repo) });
    const ans3 = await call3;
    const cursor3 = host3.read(ans3.http!.body as ManagedStream<Uint8Array, HttpStreamError>);
    const first3 = await cursor3.next();
    expect(first3.done).toBe(false);
    const second3 = cursor3.next();
    await pullEnteredPromise;
    abortCtrl.abort('client-cancelled');
    const secondResult = await second3;
    expect(secondResult.done).toBe(true);
    releasePull();
    host3.discard(call3);
    host3.close();
    const settled3 = await Promise.allSettled(waitUntilWork);
    expect(settled3.some(s => s.status === 'rejected' && s.reason === lateAbortPanic)).toBe(true);
  });

  it('normalizes OpenAI Chat Completions and Responses usage and degrades safely without RangeError on inconsistent cache totals', () => {
    const warnings: string[] = [];
    const warn = (message: string) => { warnings.push(message); };

    // Conflicting declaredExclusive + inclusive total_tokens logs warning and does NOT throw RangeError.
    expect(shouldFoldExclusiveCacheTokens(true, {
      inputTokens: 100,
      outputTokens: 20,
      totalTokens: 120,
      cacheRead: 40,
      cacheWrite: 0,
    }, 'up/model', warn)).toBe(false);
    expect(warnings).toHaveLength(1);

    // cached > inputTokens without exclusive witness logs warning and folds safely so splitInclusiveInputTokens never underflows.
    expect(shouldFoldExclusiveCacheTokens(false, {
      inputTokens: 50,
      outputTokens: 20,
      totalTokens: undefined,
      cacheRead: 80,
      cacheWrite: 0,
    }, 'up/model', warn)).toBe(true);
    expect(warnings).toHaveLength(2);

    // Chat Completions 4 normalization rules + split choices: [].
    const rawChatChunk = {
      id: 'c1',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'gpt-4o',
      choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: 'stop' }],
      usage: {
        prompt_tokens: 50,
        completion_tokens: 30,
        total_tokens: 180,
        prompt_cache_hit_tokens: 100,
        prompt_cache_miss_tokens: 50,
        reasoning_tokens: 12,
      },
    } as unknown as OpenAIChatCompletionsStreamEvent;
    const normalizedChunks = normalizeOpenAIChatCompletionsUsageEvent(rawChatChunk, {
      declaredExclusive: false,
      identity: 'up/gpt-4o',
      warn,
    });
    expect(normalizedChunks).toHaveLength(2);
    expect(normalizedChunks[0]?.usage).toBeUndefined();
    expect(normalizedChunks[1]?.choices).toEqual([]);
    expect(normalizedChunks[1]?.usage).toEqual({
      prompt_tokens: 150,
      completion_tokens: 30,
      total_tokens: 180,
      prompt_tokens_details: { cached_tokens: 100 },
      completion_tokens_details: { reasoning_tokens: 12 },
    });
    expect(splitInclusiveInputTokens(150, 100, 0)).toEqual({ input: 50, cacheRead: 100, cacheWrite: 0 });

    // Responses 2 normalization rules.
    const rawRespEvent = {
      type: 'response.completed',
      sequence_number: 1,
      response: {
        id: 'resp_1',
        object: 'response',
        model: 'gpt-4o',
        status: 'completed',
        output: [],
        usage: {
          input_tokens: 40,
          output_tokens: 10,
          total_tokens: 150,
          input_tokens_details: { cached_tokens: 60, cache_creation_input_tokens: 40 },
        },
      },
    } as unknown as OpenAIResponsesStreamEventEx;
    const normalizedResp = normalizeOpenAIResponsesUsageEvent(rawRespEvent, {
      declaredExclusive: false,
      identity: 'up/gpt-4o',
      warn,
    });
    expect((normalizedResp as { response: { usage: unknown } }).response.usage).toEqual({
      input_tokens: 140,
      output_tokens: 10,
      total_tokens: 150,
      input_tokens_details: { cached_tokens: 60, cache_write_tokens: 40 },
    });
  });

  it('renders protocol errors preserving upstream JSON/headers and maps Gemini INTERNAL status to HTTP 500', async () => {
    expect(allowsBody(200)).toBe(true);
    expect(allowsBody(204)).toBe(false);
    expect(allowsBody(304)).toBe(false);
    expect(allowsBody(101)).toBe(false);

    const preserved = renderProtocolError(
      { source: 'upstream', status: 429, headers: [['retry-after', '12'], ['content-encoding', 'gzip']], body: { error: { code: 'rate_limit', message: 'slow down' } } },
      null,
      'openai',
    );
    expect(preserved.status).toBe(429);
    expect(JSON.parse(new TextDecoder().decode(preserved.body))).toEqual({ error: { code: 'rate_limit', message: 'slow down' } });
    expect(preserved.headers).toContainEqual(['retry-after', '12']);
    expect(preserved.headers.find(([k]) => k === 'content-encoding')).toBeUndefined();

    // Non-JSON upstream text synthesizes client protocol envelope; Gemini 504 maps INTERNAL -> HTTP 500.
    const geminiNonJson = renderProtocolError(
      { source: 'upstream', status: 504, body: '<html>gateway timeout</html>' },
      null,
      'gemini',
    );
    expect(geminiNonJson.status).toBe(500);
    expect(JSON.parse(new TextDecoder().decode(geminiNonJson.body))).toEqual({
      error: { code: 500, message: '<html>gateway timeout</html>', status: 'INTERNAL' },
    });

    const geminiPanic = panicResponse(new Error('boom'), 'gemini', 504);
    expect(geminiPanic.status).toBe(500);
    const geminiPanicBody = await geminiPanic.json() as { error: { code: number; status: string } };
    expect(geminiPanicBody.error).toMatchObject({ code: 500, status: 'INTERNAL' });

    // Gemini upstream single-element array error string preserves raw JSON and maps RPC HTTP status.
    const geminiArrayBody = '[{"error":{"code":429,"message":"quota exhausted","status":"RESOURCE_EXHAUSTED"}}]';
    const geminiArrayRendered = renderProtocolError(
      { source: 'upstream', status: 500, body: geminiArrayBody },
      null,
      'gemini',
    );
    expect(geminiArrayRendered.status).toBe(429);
    expect(new TextDecoder().decode(geminiArrayRendered.body)).toBe(geminiArrayBody);

    // Parsed JSON array error bodies (FastAPI/Pydantic and Gemini arrays) are preserved verbatim as JSON.
    const pydanticArray = [{ loc: ['body', 'model'], msg: 'field required' }];
    const pydanticRendered = renderProtocolError(
      { source: 'upstream', status: 422, body: pydanticArray },
      null,
      'openai',
    );
    expect(pydanticRendered.status).toBe(422);
    expect(JSON.parse(new TextDecoder().decode(pydanticRendered.body))).toEqual(pydanticArray);

    const geminiSingleParsed = [{ error: { code: 429, message: 'quota exhausted', status: 'RESOURCE_EXHAUSTED' } }];
    const geminiSingleParsedRendered = renderProtocolError(
      { source: 'upstream', status: 500, body: geminiSingleParsed },
      null,
      'gemini',
    );
    expect(geminiSingleParsedRendered.status).toBe(429);
    expect(JSON.parse(new TextDecoder().decode(geminiSingleParsedRendered.body))).toEqual(geminiSingleParsed);

    const geminiMultiArray = [
      { error: { code: 400, message: 'first error', status: 'INVALID_ARGUMENT' } },
      { error: { code: 400, message: 'second error', status: 'INVALID_ARGUMENT' } },
    ];
    const geminiMultiRendered = renderProtocolError(
      { source: 'upstream', status: 400, body: geminiMultiArray },
      null,
      'gemini',
    );
    expect(geminiMultiRendered.status).toBe(400);
    expect(JSON.parse(new TextDecoder().decode(geminiMultiRendered.body))).toEqual(geminiMultiArray);

    // Raw-number JSON error code parsed with preserveRawNumbers is still recognized for Gemini status extraction.
    const rawNumberGeminiError = parseJsonBytes(
      new TextEncoder().encode('{"error":{"code":429.0,"message":"quota","status":"RESOURCE_EXHAUSTED"}}'),
      { preserveRawNumbers: true },
    );
    expect(rawNumberGeminiError.ok).toBe(true);
    if (rawNumberGeminiError.ok) {
      const renderedRawCode = renderProtocolError(
        { source: 'upstream', status: 500, body: rawNumberGeminiError.value as Record<string, unknown> },
        null,
        'gemini',
      );
      expect(renderedRawCode.status).toBe(429);
    }

    // mergeForwardedHttpHeaders preserves repeated upstream header multiplicity while replacing overridden base headers and dropping blocked headers.
    const merged = mergeForwardedHttpHeaders(
      [['content-type', 'application/json'], ['x-keep', '1'], ['x-override', 'old']],
      [['x-override', 'new-1'], ['x-override', 'new-2'], ['x-trace', 't1'], ['x-trace', 't2'], ['set-cookie', 's=1'], ['connection', 'keep-alive']],
    );
    expect(merged).toEqual([
      ['content-type', 'application/json'],
      ['x-keep', '1'],
      ['x-override', 'new-1'],
      ['x-override', 'new-2'],
      ['x-trace', 't1'],
      ['x-trace', 't2'],
    ]);
  });

  it('createSubRequestServices omits dump, uses unwrappedFetcher, and shares caches; externalImageFetcher evicts aborted entries', async () => {
    const repo = new InMemoryRepo();
    installDumpStubs(initDumpStore, initDumpBroker);
    const auth = await makeAuth(repo);
    const dump = new DumpAccumulator(
      { ...auth.apiKey, dumpRetentionSeconds: 3600 },
      { method: 'POST', path: '/v1/responses', headers: [], bodyByteLength: 2, streamError: null },
      new Uint8Array([123, 125]),
      Date.now(),
      repo,
    );
    const wrappedFn = async () => async () => new Response('wrapped');
    const unwrappedFn = async () => async () => new Response('unwrapped');
    const parent = makeServices(repo, { dump, fetcher: wrappedFn, unwrappedFetcher: unwrappedFn });
    const sub = createSubRequestServices(parent);

    expect(sub.dump).toBeUndefined();
    expect(sub.fetcher).toBe(unwrappedFn);
    expect(sub.affinityCodec).toBe(parent.affinityCodec);
    expect(sub.sidecarCodec).toBe(parent.sidecarCodec);
    expect(sub.externalImageFetcher).toBe(parent.externalImageFetcher);
    expect(sub.localWebSearch).toBe(parent.localWebSearch);

    // External image fetcher: aborted first caller does not poison cache for next caller.
    let attempt = 0;
    const imgFetcher = createExternalImageFetcher({
      fetchResource: async (_url, signal) => {
        attempt += 1;
        if (attempt === 1) {
          throw signal.reason ?? new Error('aborted');
        }
        return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'image/png' } });
      },
    });
    const aborted = new AbortController();
    const pending1 = imgFetcher('https://cdn.example.com/img.png', aborted.signal);
    aborted.abort('client-left');
    const res1 = await pending1;
    expect(res1.type).toBe('transport-error');

    const res2 = await imgFetcher('https://cdn.example.com/img.png');
    expect(res2).toMatchObject({ type: 'success', status: 200, mediaType: 'image/png' });
    expect(attempt).toBe(2);

    // Concurrent waiters on same URL: aborting one caller does NOT abort the shared flight
    // for another active caller (with or without signal), while aborting ALL waiters aborts + evicts.
    let sharedFetches = 0;
    const signals: AbortSignal[] = [];
    const resolvers: Array<() => void> = [];
    const sharedImgFetcher = createExternalImageFetcher({
      fetchResource: async (_url, signal) => {
        sharedFetches += 1;
        signals.push(signal);
        await new Promise<void>((resolve, reject) => {
          const onAbort = () => reject(signal.reason ?? new Error('aborted'));
          if (signal.aborted) { onAbort(); return; }
          signal.addEventListener('abort', onAbort, { once: true });
          resolvers.push(() => {
            signal.removeEventListener('abort', onAbort);
            resolve();
          });
        });
        return new Response(new Uint8Array([9, 8, 7]), { status: 200, headers: { 'content-type': 'image/webp' } });
      },
    });

    const ctrlA = new AbortController();
    const ctrlB = new AbortController();
    const pA = sharedImgFetcher('https://cdn.example.com/shared.webp', ctrlA.signal);
    const pB = sharedImgFetcher('https://cdn.example.com/shared.webp', ctrlB.signal);
    ctrlA.abort('caller-a-left');
    expect(await pA).toEqual({ type: 'transport-error', error: 'caller-a-left' });
    expect(signals[0]?.aborted).toBe(false);
    resolvers[0]?.();
    expect(await pB).toMatchObject({ type: 'success', status: 200, mediaType: 'image/webp' });
    expect(sharedFetches).toBe(1);

    // Signal-less waiter keeps shared flight alive even when a concurrent signal waiter aborts.
    const ctrlC = new AbortController();
    const pNoSig = sharedImgFetcher('https://cdn.example.com/nosig.webp');
    const pWithSig = sharedImgFetcher('https://cdn.example.com/nosig.webp', ctrlC.signal);
    ctrlC.abort('caller-c-left');
    expect(await pWithSig).toEqual({ type: 'transport-error', error: 'caller-c-left' });
    expect(signals[1]?.aborted).toBe(false);
    resolvers[1]?.();
    expect(await pNoSig).toMatchObject({ type: 'success', status: 200, mediaType: 'image/webp' });

    // Aborting ALL active waiters aborts the flight controller and evicts cache for a fresh retry.
    const ctrlD = new AbortController();
    const ctrlE = new AbortController();
    const pD = sharedImgFetcher('https://cdn.example.com/all-abort.webp', ctrlD.signal);
    const pE = sharedImgFetcher('https://cdn.example.com/all-abort.webp', ctrlE.signal);
    ctrlD.abort('d-left');
    expect(signals[2]?.aborted).toBe(false);
    ctrlE.abort('e-left');
    expect(await pD).toEqual({ type: 'transport-error', error: 'd-left' });
    expect(await pE).toEqual({ type: 'transport-error', error: 'e-left' });
    expect(signals[2]?.aborted).toBe(true);
    const pRetry = sharedImgFetcher('https://cdn.example.com/all-abort.webp');
    resolvers[3]?.();
    expect(await pRetry).toMatchObject({ type: 'success', status: 200 });
    expect(sharedFetches).toBe(4);
  });
});
