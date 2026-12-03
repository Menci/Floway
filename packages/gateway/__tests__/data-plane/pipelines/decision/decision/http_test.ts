import { afterEach, describe, expect, test, vi } from 'vitest';

import {
  createGatewayServices,
  type GatewayRequestAuth,
  type GatewayServices,
} from '../../../../../src/data-plane/pipelines/common/services.ts';
import { createDecisionHttpPipeline } from '../../../../../src/data-plane/pipelines/decision/decision/http.ts';
import { InMemoryRepo } from '../../../../repo/memory.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { asEntry, optional, required } from '@floway-dev/pipeline';
import type { DecisionProtocol } from '@floway-dev/protocols/common';
import {
  createTestHostScope,
  stubUpstreamModel,
} from '@floway-dev/test-utils';
import {
  OPTIONAL_FLAG_IDS,
  upstreamEntrySlots,
  upstreamExitSlots,
  upstreamOperationFacts,
  type FlagDefaults,
  type UpstreamKind,
  type UpstreamOutcome,
  type UpstreamPlugin,
  type UpstreamRecord,
  type UpstreamRequestEntry,
} from '@floway-dev/upstream';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const emptyDefaultFlags = Object.fromEntries(
  OPTIONAL_FLAG_IDS.map(id => [id, false]),
) as FlagDefaults;

const makeUpstreamRecord = (id: string, kind: UpstreamKind): UpstreamRecord => ({
  id,
  kind,
  name: id,
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  config: {},
  state: null,
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 0,
});

const adminAuth: GatewayRequestAuth = {
  apiKey: {
    id: 'key_decision',
    userId: 1,
    name: 'decision-key',
    upstreamIds: null,
    randomizeUpstreams: false,
    dumpRetentionSeconds: null,
    openaiResponsesRetentionSeconds: 0,
  },
  user: { id: 1, username: 'admin', isAdmin: true },
};

const seedDecisionUpstream = async (
  repo: InMemoryRepo,
  id: string,
  kind: UpstreamKind,
  targetProtocol: DecisionProtocol,
): Promise<void> => {
  await repo.upstreams.insertAtEnd({
    upstream: makeUpstreamRecord(id, kind),
    modelsWrite: {
      models: [{
        source: 'auto',
        model: stubUpstreamModel({
          id: 'decision-1',
          upstreamModelId: 'decision-1',
          kind: 'decision',
          endpoints: { decision: {} },
          decisionTarget: { protocol: targetProtocol },
        }),
      }],
      cacheAction: { kind: 'set-fresh', revision: 1, fetchedAt: Date.now() },
    },
  });
};

const makeDecisionPlugin = (
  kind: UpstreamKind,
  handler: (facts: UpstreamRequestEntry<'decision'>) => {
    readonly http: HttpResponseFact | null;
    readonly outcome: UpstreamOutcome<'decision'>;
    readonly usageModelKey?: string;
  },
): UpstreamPlugin => {
  const space = upstreamOperationFacts<'decision'>();
  const stage = space.defineStage({
    name: `fake:${kind}:decision`,
    request: { needs: upstreamEntrySlots<'decision'>() },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'decision'>>(),
        usageModelKey: optional<string>(),
      },
    },
    execute: async facts => handler(facts),
  });
  return {
    kind,
    defaultFlags: emptyDefaultFlags,
    pipelines: {
      decision: space.compose(`fake:${kind}:decision`, {
        entry: upstreamEntrySlots<'decision'>(),
        exit: upstreamExitSlots<'decision'>(),
        stages: [],
        ending: stage,
      }),
    },
    getModels: async () => [],
  };
};

const makeServices = (repo: InMemoryRepo, plugins: ReadonlyMap<UpstreamKind, UpstreamPlugin>): GatewayServices =>
  createGatewayServices({
    auth: adminAuth,
    repo,
    runtimeLocation: 'TEST',
    plugins,
    serverSecret: '00'.repeat(32),
  });

afterEach(() => {
  vi.restoreAllMocks();
});

describe('decision HTTP pipelines', () => {
  test('composes both static dialect targets with homogeneous 5-key HTTP entry', () => {
    const plugins = new Map<UpstreamKind, UpstreamPlugin>();
    expect(() => asEntry(createDecisionHttpPipeline('typesafe-systemone', plugins))).not.toThrow();
    expect(() => asEntry(createDecisionHttpPipeline('openai-decisions', plugins))).not.toThrow();
  });

  test('cross-dialect decision preserves raw number digits and parses upstream bytes ONCE', async () => {
    const repo = new InMemoryRepo();
    await seedDecisionUpstream(repo, 'up_sysone', 'custom', 'typesafe-systemone');

    const upstreamRaw = '{"model":"decision-1","answers":{"is_spam":{"type":"noul","noul":1.0}},"usage":{"input_tokens":45,"output_tokens":5}}';
    const plugins = new Map<UpstreamKind, UpstreamPlugin>([
      ['custom', makeDecisionPlugin('custom', () => ({
        http: { status: 200, headers: [['content-type', 'application/json']], body: null, startedAt: 10 },
        outcome: { kind: 'result', value: encoder.encode(upstreamRaw) },
      }))],
    ]);

    const entry = asEntry(createDecisionHttpPipeline('openai-decisions', plugins));
    const { host, settle, errors } = createTestHostScope();
    const parseSpy = vi.spyOn(JSON, 'parse');

    const call = host.run(entry, {
      'http.url': 'https://gateway.local/v1/decisions',
      'http.method': 'POST',
      'http.headers': [['content-type', 'application/json']],
      'http.body': encoder.encode(JSON.stringify({
        model: 'decision-1',
        input: 'Free money click now',
        questions: [{ type: 'predicate', name: 'is_spam', instructions: 'Is this spam?' }],
      })),
      'serve.startedAt': 100,
    }, { services: makeServices(repo, plugins) });
    const answer = await call;

    // Upstream response body is decoded exactly once (NOT 3 times across egress/usage/encode).
    const upstreamParseCalls = parseSpy.mock.calls.filter(([text]) => text === upstreamRaw);
    expect(upstreamParseCalls).toHaveLength(1);
    parseSpy.mockRestore();

    expect(answer.http?.status).toBe(200);
    const renderedText = decoder.decode(answer.http?.body as Uint8Array);
    // Raw probability token `1.0` stays intact rather than collapsing to `1`.
    expect(renderedText).toContain('"probability":1.0');
    expect(JSON.parse(renderedText)).toEqual({
      model: 'decision-1',
      answers: [{ type: 'predicate', name: 'is_spam', probability: 1 }],
      usage: { input_tokens: 45, output_tokens: 5 },
    });

    // Decision bills input tokens only.
    const usageEntries = await host.read(answer.usage!);
    expect(usageEntries).toHaveLength(1);
    expect(usageEntries[0]?.measurement?.quantities).toEqual({ input_tokens: '45' });

    host.abort(call).discard();
    host.close();
    await settle();
    expect(errors).toEqual([]);
  });

  test('cross-dialect refusal incompatible with System One turns into upstream 502 error and triggers failover', async () => {
    const repo = new InMemoryRepo();
    await seedDecisionUpstream(repo, 'up_refusal', 'custom', 'openai-decisions');
    await seedDecisionUpstream(repo, 'up_ok', 'azure', 'openai-decisions');

    const plugins = new Map<UpstreamKind, UpstreamPlugin>([
      ['custom', makeDecisionPlugin('custom', () => ({
        http: { status: 200, headers: [['content-type', 'application/json']], body: null, startedAt: 10 },
        outcome: {
          kind: 'result',
          value: encoder.encode(JSON.stringify({
            model: 'decision-1',
            answers: [{ type: 'refusal', name: 'is_ok' }],
          })),
        },
      }))],
      ['azure', makeDecisionPlugin('azure', () => ({
        http: { status: 200, headers: [['content-type', 'application/json']], body: null, startedAt: 20 },
        outcome: {
          kind: 'result',
          value: encoder.encode(JSON.stringify({
            model: 'decision-1',
            answers: [{ type: 'predicate', name: 'is_ok', probability: 0.75 }],
            usage: { input_tokens: 15 },
          })),
        },
      }))],
    ]);

    const entry = asEntry(createDecisionHttpPipeline('typesafe-systemone', plugins));
    const { host, settle, errors } = createTestHostScope();

    const call = host.run(entry, {
      'http.url': 'https://gateway.local/v1/systemone',
      'http.method': 'POST',
      'http.headers': [['content-type', 'application/json']],
      'http.body': encoder.encode(JSON.stringify({
        model: 'decision-1',
        state: 'check this',
        questions: { is_ok: { type: 'noul', instructions: 'Is it ok?' } },
      })),
      'serve.startedAt': 100,
    }, { services: makeServices(repo, plugins) });
    const answer = await call;

    expect(answer.http?.status).toBe(200);
    expect(answer.selectedCandidate?.upstream.id).toBe('up_ok');

    host.abort(call).discard();
    host.close();
    await settle();
    expect(errors).toEqual([]);

    const perf = await repo.performance.listAll();
    expect(perf.find(row => row.upstream === 'up_refusal')?.errorsNoOutput).toBe(1);
    expect(perf.find(row => row.upstream === 'up_ok')?.neutral).toBe(1);
  });
});
