import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { DATA_PLANE_HTTP_ROUTES_BY_ID } from '../../../../src/data-plane/http/routes-table.ts';
import {
  servePipelineHttp,
  type HttpPipelineEntry,
  type HttpPipelineEntryInput,
  type HttpPipelineEntryOutput,
} from '../../../../src/data-plane/http/serve-pipeline-http.ts';
import {
  gatewayBaseFacts,
  type GatewayAuth,
  type SelectedCandidate,
  type UsageEntry,
} from '../../../../src/data-plane/pipelines/common/facts.ts';
import { createGatewayServices, type GatewayServices } from '../../../../src/data-plane/pipelines/common/services.ts';
import { stripAuthHeadersStage } from '../../../../src/data-plane/pipelines/common/stages/strip-auth-headers.ts';
import { createDecisionHttpPipeline } from '../../../../src/data-plane/pipelines/decision/decision/http.ts';
import type { AuthVars } from '../../../../src/middleware/auth.ts';
import type { ApiKey, User } from '../../../../src/repo/types.ts';
import { flagDefaultsForKind } from '../../../../src/upstreams/plugins.ts';
import { InMemoryRepo } from '../../../repo/memory.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { asEntry, optional, required, type Deferred, type Pipeline } from '@floway-dev/pipeline';
import type { DecisionProtocol, DecisionTarget, ModelPricing } from '@floway-dev/protocols/common';
import { DEFAULT_DECISION_PATHS, serializeDecisionRequest } from '@floway-dev/protocols/decision';
import {
  createUpstreamDialStage,
  defaultParseResponseConfig,
  encodeJsonBody,
  httpTerminal,
  joinBaseAndPath,
  upstreamEntrySlots,
  upstreamExitSlots,
  upstreamOperationFacts,
  type Fetcher,
  type UpstreamKind,
  type UpstreamModel,
  type UpstreamPlugin,
  type UpstreamRecord,
} from '@floway-dev/upstream';

const SERVER_SECRET = '55'.repeat(32);

const wrapHttpHandlerAsEntry = (
  handler: Pipeline<
    HttpPipelineEntryInput,
    HttpPipelineEntryOutput,
    GatewayServices,
    keyof HttpPipelineEntryInput,
    keyof HttpPipelineEntryOutput
  >,
): HttpPipelineEntry => asEntry(gatewayBaseFacts.compose('test-decision-http-entry', {
  entry: {
    'http.url': required<string>(),
    'http.method': required<string>(),
    'http.headers': required<HttpHeaders>(),
    'http.body': required<Uint8Array | null>(),
    'serve.startedAt': required<number>(),
    auth: required<GatewayAuth>(),
  },
  exit: {
    http: required<HttpResponseFact | null>(),
    selectedCandidate: optional<SelectedCandidate>(),
    usage: optional<Deferred<readonly UsageEntry[]>>(),
  },
  stages: [stripAuthHeadersStage],
  ending: gatewayBaseFacts.defineStage({
    name: 'test-decision-dispatch',
    request: {
      needs: {
        'http.url': required<string>(),
        'http.method': required<string>(),
        'http.headers': required<HttpHeaders>(),
        'http.body': required<Uint8Array | null>(),
        'serve.startedAt': required<number>(),
        auth: required<GatewayAuth>(),
      },
    },
    into: {
      handler: {
        response: {
          needs: {
            http: required<HttpResponseFact | null>(),
            selectedCandidate: optional<SelectedCandidate>(),
            usage: optional<Deferred<readonly UsageEntry[]>>(),
          },
        },
      },
    },
    execute: async (facts, scope) => await scope.into.handler(facts),
  }),
  targets: { handler },
}));

const makeDecisionPlugin = (): UpstreamPlugin => {
  const space = upstreamOperationFacts<'decision'>();
  const pipeline = space.compose('test-custom:decision', {
    entry: upstreamEntrySlots<'decision'>(),
    exit: upstreamExitSlots<'decision'>(),
    stages: [
      createUpstreamDialStage<'decision'>({
        name: 'test-custom:decision:dial',
        prepare: ({ upstream, model, payload, 'http.headers': headers }) => {
          const target = model.decisionTarget!;
          const body = serializeDecisionRequest(target.protocol, model.upstreamModelId, payload);
          const baseUrl = (upstream.config as { baseUrl: string }).baseUrl;
          return {
            ok: true,
            value: {
              url: joinBaseAndPath(baseUrl, target.path ?? DEFAULT_DECISION_PATHS[target.protocol]),
              headers: [...headers, ['content-type', 'application/json']],
              body: encodeJsonBody(body),
            },
          };
        },
        parse: defaultParseResponseConfig('decision'),
      }),
    ],
    ending: httpTerminal,
  });

  return {
    kind: 'custom',
    defaultFlags: flagDefaultsForKind('custom'),
    pipelines: { decision: pipeline },
    getModels: async () => [],
  };
};

const setupDecisionApp = async (
  fetcher: Fetcher,
  upstreams: ReadonlyArray<{
    readonly id: string;
    readonly baseUrl: string;
    readonly sortOrder?: number;
    readonly target: DecisionTarget;
    readonly pricing?: ModelPricing;
  }>,
) => {
  const repo = new InMemoryRepo();
  const user: User = (await repo.users.getById(1))!;
  const apiKey: ApiKey = {
    id: 'key_decision',
    userId: user.id,
    name: 'decision-key',
    key: 'sk-decision-key',
    serverSecret: SERVER_SECRET,
    createdAt: '2026-01-01T00:00:00.000Z',
    upstreamIds: null,
    randomizeUpstreams: false,
    deletedAt: null,
    dumpRetentionSeconds: null,
    openaiResponsesRetentionSeconds: 0,
  };
  await repo.apiKeys.save(apiKey);

  for (const spec of upstreams) {
    const upstream: UpstreamRecord = {
      id: spec.id,
      kind: 'custom',
      name: spec.id,
      enabled: true,
      usageRefreshIntervalMinutes: 0,
      sortOrder: spec.sortOrder ?? 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      config: { baseUrl: spec.baseUrl, apiKey: 'sk-dec', endpoints: {}, ingressHeadersRules: [] },
      state: null,
      flagOverrides: {},
      disabledPublicModelIds: [],
      proxyFallbackList: [],
      modelPrefix: null,
      hue: 210,
    };
    const model: UpstreamModel = {
      id: 'public-decision',
      upstreamModelId: 'raw-decision',
      limits: {},
      kind: 'decision',
      endpoints: { decision: {} },
      decisionTarget: spec.target,
      opaqueBlobCompatibilityScope: { bindToUpstream: true },
      enabledFlags: [],
      ...(spec.pricing === undefined ? {} : { pricing: spec.pricing }),
    };
    await repo.upstreams.insert({
      upstream,
      modelsWrite: {
        models: [{ model, source: 'manual' }],
        cacheAction: { kind: 'set-fresh', revision: 1, fetchedAt: Date.now() },
      },
    });
  }

  const plugins = { custom: makeDecisionPlugin() } as Readonly<Record<UpstreamKind, UpstreamPlugin>>;
  const services = createGatewayServices({
    repo,
    runtimeLocation: 'TEST',
    plugins,
    serverSecret: SERVER_SECRET,
    fetcher: async () => fetcher,
    unwrappedFetcher: async () => fetcher,
  });
  const background: Promise<unknown>[] = [];

  const entries: Record<DecisionProtocol, HttpPipelineEntry> = {
    'typesafe-systemone': wrapHttpHandlerAsEntry(createDecisionHttpPipeline('typesafe-systemone', plugins)),
    'openai-decisions': wrapHttpHandlerAsEntry(createDecisionHttpPipeline('openai-decisions', plugins)),
  };

  const app = new Hono<{ Variables: AuthVars }>();
  app.use('*', async (c, next) => {
    c.set('apiKey', apiKey);
    c.set('user', user);
    await next();
  });
  app.post('/v1/systemone', c => servePipelineHttp(c, {
    entry: entries['typesafe-systemone'],
    panicResponse: DATA_PLANE_HTTP_ROUTES_BY_ID.typesafeSystemOne.panicResponse,
    plugins,
    repo,
    runtimeLocation: 'TEST',
    waitUntil: work => { background.push(work); },
    services,
  }));
  app.post('/v1/decisions', c => servePipelineHttp(c, {
    entry: entries['openai-decisions'],
    panicResponse: DATA_PLANE_HTTP_ROUTES_BY_ID.openAiDecisions.panicResponse,
    plugins,
    repo,
    runtimeLocation: 'TEST',
    waitUntil: work => { background.push(work); },
    services,
  }));

  const flush = async () => {
    await Promise.all(background.splice(0));
  };

  return { app, repo, flush };
};

describe('decision/decision static dialect pipelines', () => {
  it('forwards same-dialect System One verbatim, translates cross-dialect OpenAI Decisions <-> System One preserving raw probability digits, and bills input_tokens only', async () => {
    let lastUrl = '';
    let lastBody: unknown;
    const fetcher: Fetcher = async (url, init) => {
      lastUrl = url;
      lastBody = JSON.parse(new TextDecoder().decode(init?.body as Uint8Array));
      if (url.endsWith('/v1/systemone')) {
        return new Response(
          '{"model":"microsoft-decision-1","answers":{"team":{"type":"choice","choice":"engineering","confidence":1.0,"probabilities":{"billing":0.00,"engineering":1.00}}},"usage":{"input_tokens":56,"output_tokens":1}}',
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        '{"model":"gpt-6-decisions","answers":[{"type":"predicate","name":"is_bug","probability":0.9500}],"usage":{"input_tokens":30,"output_tokens":2}}',
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const envSysOne = await setupDecisionApp(fetcher, [{
      id: 'up-sysone',
      baseUrl: 'https://sysone.test',
      target: { protocol: 'typesafe-systemone' },
      pricing: { entries: [{ rates: { input_tokens: '0.000042' } }] },
    }]);

    // 1. Same-dialect System One forwards raw bytes verbatim.
    const sameRes = await envSysOne.app.request('/v1/systemone', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'public-decision',
        state: 'The API returns 500.',
        questions: { team: { type: 'choice', instructions: 'Which team?', criteria: { billing: 'Charges', engineering: 'Bugs' } } },
      }),
    });
    expect(sameRes.status).toBe(200);
    expect(await sameRes.text()).toContain('"confidence":1.0');
    expect(lastUrl).toBe('https://sysone.test/v1/systemone');
    expect(lastBody).toMatchObject({ model: 'raw-decision' });

    // 2. Cross-dialect OpenAI Decisions -> System One preserves raw digits (1.0, 0.00, 1.00).
    const crossRes = await envSysOne.app.request('/v1/decisions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'public-decision',
        input: 'The API returns 500.',
        questions: [{
          type: 'choice',
          name: 'team',
          instructions: 'Which team?',
          choices: [{ value: 'billing', description: 'Charges' }, { value: 'engineering', description: 'Bugs' }],
        }],
      }),
    });
    expect(crossRes.status).toBe(200);
    const crossText = await crossRes.text();
    expect(crossText).toContain('"confidence":1.0');
    expect(crossText).toContain('"probability":1.00');
    expect(JSON.parse(crossText)).toEqual({
      model: 'microsoft-decision-1',
      answers: [{
        type: 'choice',
        name: 'team',
        choice: 'engineering',
        confidence: 1,
        probabilities: [{ value: 'billing', probability: 0 }, { value: 'engineering', probability: 1 }],
      }],
      usage: { input_tokens: 56, output_tokens: 1 },
    });

    await envSysOne.flush();
    const usage = await envSysOne.repo.usage.listAll();
    expect(usage).toHaveLength(1);
    expect(usage[0]?.requests).toBe(2);
    expect(usage[0]?.metrics).toEqual([{ metric: 'input_tokens', quantity: '112', unitPrice: '0.000042' }]);
    const [perf] = await envSysOne.repo.performance.listAll();
    expect(perf).toMatchObject({ operation: 'decision', requests: 2, neutral: 2, errorsNoOutput: 0 });

    // 3. Cross-dialect System One -> OpenAI Decisions preserves raw probability digits (0.9500).
    const envOpenAI = await setupDecisionApp(fetcher, [{
      id: 'up-openai-dec',
      baseUrl: 'https://openai-dec.test',
      target: { protocol: 'openai-decisions' },
    }]);
    const crossBack = await envOpenAI.app.request('/v1/systemone', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'public-decision',
        state: 'Crash stack trace',
        questions: { is_bug: { type: 'noul', instructions: 'Is this a bug?' } },
      }),
    });
    expect(crossBack.status).toBe(200);
    expect(await crossBack.text()).toContain('"noul":0.9500');
    await envOpenAI.flush();
  });

  it('converts cross-dialect parse errors and unrepresentable refusals into ordinary 502 error outcomes at egress (enabling failover and perf failure recording)', async () => {
    const fetcher: Fetcher = async url => {
      if (url.startsWith('https://nonjson.test')) {
        return new Response('upstream is unavailable', { status: 200, headers: { 'content-type': 'text/plain' } });
      }
      if (url.startsWith('https://refusal.test')) {
        return Response.json({
          model: 'gpt-6-decisions',
          answers: [{ type: 'refusal', name: 'is_bug' }],
          usage: { input_tokens: 12 },
        });
      }
      return Response.json({
        model: 'microsoft-decision-1',
        answers: { is_bug: { type: 'noul', noul: 0.75 } },
        usage: { input_tokens: 15 },
      });
    };

    // 1. Non-JSON cross-dialect -> ordinary 502 error outcome + errorsNoOutput=1 + zero usage.
    const envNonJson = await setupDecisionApp(fetcher, [{
      id: 'up-nonjson',
      baseUrl: 'https://nonjson.test',
      target: { protocol: 'typesafe-systemone' },
    }]);
    const resNonJson = await envNonJson.app.request('/v1/decisions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'public-decision',
        input: '500 error',
        questions: [{ type: 'predicate', name: 'is_bug', instructions: 'Bug?' }],
      }),
    });
    expect(resNonJson.status).toBe(502);
    await envNonJson.flush();
    expect((await envNonJson.repo.performance.listAll())[0]).toMatchObject({ operation: 'decision', errorsNoOutput: 1 });
    expect(await envNonJson.repo.usage.listAll()).toHaveLength(0);

    // 2. OpenAI refusal targeting System One client -> ordinary 502 error outcome + retains observed input_tokens=12.
    const envRefusal = await setupDecisionApp(fetcher, [{
      id: 'up-refusal',
      baseUrl: 'https://refusal.test',
      target: { protocol: 'openai-decisions' },
    }]);
    const resRefusal = await envRefusal.app.request('/v1/systemone', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'public-decision',
        state: 'sensitive',
        questions: { is_bug: { type: 'noul', instructions: 'Bug?' } },
      }),
    });
    expect(resRefusal.status).toBe(502);
    await envRefusal.flush();
    expect((await envRefusal.repo.performance.listAll())[0]).toMatchObject({ operation: 'decision', errorsNoOutput: 1 });
    expect((await envRefusal.repo.usage.listAll())[0]?.metrics).toEqual([{ metric: 'input_tokens', quantity: '12', unitPrice: null }]);

    // 3. Failover recovers when backup candidate returns valid cross-dialect JSON.
    const envFailover = await setupDecisionApp(fetcher, [
      { id: 'up-nonjson', baseUrl: 'https://nonjson.test', sortOrder: 1, target: { protocol: 'typesafe-systemone' } },
      { id: 'up-ok', baseUrl: 'https://ok.test', sortOrder: 2, target: { protocol: 'typesafe-systemone' } },
    ]);
    const resRecovered = await envFailover.app.request('/v1/decisions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'public-decision',
        input: '500 error',
        questions: [{ type: 'predicate', name: 'is_bug', instructions: 'Bug?' }],
      }),
    });
    expect(resRecovered.status).toBe(200);
    expect(await resRecovered.json()).toMatchObject({ answers: [{ type: 'predicate', name: 'is_bug', probability: 0.75 }] });
    await envFailover.flush();
  });

  it('writes zero usage rows on cross-dialect refusal 502 without usage and degrades negative usage.input_tokens safely', async () => {
    const fetcher: Fetcher = async url => {
      if (url.startsWith('https://refusal-no-usage.test')) {
        return Response.json({
          model: 'gpt-6-decisions',
          answers: [{ type: 'refusal', name: 'is_bug' }],
        });
      }
      return Response.json({
        model: 'microsoft-decision-1',
        answers: { is_bug: { type: 'noul', noul: 0.6 } },
        usage: { input_tokens: -5, output_tokens: 1 },
      });
    };

    // 1. Cross-dialect refusal targeting System One with no upstream usage -> 502 + zero usage rows.
    const envRefusalNoUsage = await setupDecisionApp(fetcher, [{
      id: 'up-refusal-no-usage',
      baseUrl: 'https://refusal-no-usage.test',
      target: { protocol: 'openai-decisions' },
    }]);
    const refusalRes = await envRefusalNoUsage.app.request('/v1/systemone', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'public-decision',
        state: 'sensitive',
        questions: { is_bug: { type: 'noul', instructions: 'Bug?' } },
      }),
    });
    expect(refusalRes.status).toBe(502);
    await envRefusalNoUsage.flush();
    expect((await envRefusalNoUsage.repo.performance.listAll())[0]).toMatchObject({ operation: 'decision', errorsNoOutput: 1 });
    expect(await envRefusalNoUsage.repo.usage.listAll()).toHaveLength(0);

    // 2. Negative usage.input_tokens degrades cleanly to a request-only usage row without RangeError.
    const envNegative = await setupDecisionApp(fetcher, [{
      id: 'up-negative-usage',
      baseUrl: 'https://negative-usage.test',
      target: { protocol: 'typesafe-systemone' },
    }]);
    const negRes = await envNegative.app.request('/v1/systemone', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'public-decision',
        state: 'ok',
        questions: { is_bug: { type: 'noul', instructions: 'Bug?' } },
      }),
    });
    expect(negRes.status).toBe(200);
    await expect(envNegative.flush()).resolves.toBeUndefined();
    const usageRows = await envNegative.repo.usage.listAll();
    expect(usageRows).toHaveLength(1);
    expect(usageRows[0]).toMatchObject({ requests: 1, metrics: [] });
  });
});
