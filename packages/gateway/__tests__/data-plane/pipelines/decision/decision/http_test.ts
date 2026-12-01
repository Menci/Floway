import { expect, test } from 'vitest';

import { gatewayFactsFor } from '../../../../../src/data-plane/pipelines/common/facts.ts';
import { allowsBody, encodedHttpResponse, jsonHttpResponse } from '../../../../../src/data-plane/pipelines/common/lib/errors.ts';
import { createEncodeJsonStage } from '../../../../../src/data-plane/pipelines/common/stages/encode-json.ts';
import { createDecisionHttpPipeline } from '../../../../../src/data-plane/pipelines/decision/decision/http.ts';
import { normalizeDecisionResponse } from '../../../../../src/data-plane/pipelines/decision/decision/stages/normalize-response.ts';
import { createParseDecisionStage } from '../../../../../src/data-plane/pipelines/decision/decision/stages/parse.ts';
import { DumpAccumulator } from '../../../../../src/dump/accumulator.ts';
import { initDumpBroker, initDumpStore } from '../../../../../src/dump/registry.ts';
import { MODEL_CATALOG_REVISION } from '../../../../../src/repo/models-cache-contract.ts';
import type { UpstreamRepo } from '../../../../../src/repo/types.ts';
import { installDumpStubs } from '../../../../dump/test-fixtures.ts';
import { buildCustomUpstreamRecord } from '../../../../test-utils/app.ts';
import { buildTestApiKey, createTestGatewayServices, createTestHost, emptyFlagDefaults, httpHead } from '../../common/helpers.ts';
import { getHeader, type HttpHeaders, type HttpResponseFact } from '@floway-dev/http';
import { asEntry, optional, required } from '@floway-dev/pipeline';
import { parseJSONWithRawNumbers, type DecisionProtocol, type JsonNumber } from '@floway-dev/protocols/common';
import { renderDecisionResponse, type CanonicalDecisionRequest } from '@floway-dev/protocols/decision';
import { assertResponseCanary, createResponseCanary, stubUpstreamModelSnapshot } from '@floway-dev/test-utils';
import {
  upstreamFactsFor,
  type UpstreamModelSnapshot,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamPlugin,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const seedDecisionUpstream = async (
  upstreams: UpstreamRepo,
  id: string,
  sortOrder: number,
  modelId: string,
  protocol: DecisionProtocol,
): Promise<void> => {
  await upstreams.insert({
    upstream: buildCustomUpstreamRecord({ id, sortOrder }),
    modelsWrite: {
      models: [{
        source: 'manual',
        model: {
          id: modelId,
          upstreamModelId: `${modelId}-raw`,
          kind: 'decision',
          limits: {},
          endpoints: { decision: {} },
          decisionTarget: { protocol, path: '/v1/decisions' },
          opaqueBlobCompatibilityScope: { bindToUpstream: true },
          enabledFlags: new Set(),
        },
      }],
      cacheAction: { kind: 'set-fresh', revision: MODEL_CATALOG_REVISION, fetchedAt: Date.now() },
    },
  });
};

const makeDecisionPlugin = (
  handler: (facts: {
    readonly 'http.headers': HttpHeaders;
    readonly upstream: UpstreamSnapshot;
    readonly model: UpstreamModelSnapshot;
    readonly payload: UpstreamPayload<'decision'>;
  }) => Promise<{
    readonly http: HttpResponseFact | null;
    readonly outcome: UpstreamOutcome<'decision'>;
    readonly usageModelKey?: string;
  }>,
): UpstreamPlugin => {
  const space = upstreamFactsFor<'decision'>();
  const stage = space.defineStage({
    name: 'mock.custom.decision',
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        payload: required<UpstreamPayload<'decision'>>(),
      },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'decision'>>(),
        usageModelKey: optional<string>(),
      },
    },
    async execute(facts) {
      return await handler(facts);
    },
  });

  const pipeline = space.compose('mock.custom.decision.pipeline', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModelSnapshot>(),
      payload: required<UpstreamPayload<'decision'>>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'decision'>>(),
      usageModelKey: optional<string>(),
    },
    stages: [],
    ending: stage,
  });

  return {
    kind: 'custom',
    defaultFlags: emptyFlagDefaults,
    getModels: async () => [],
    runScheduledTask: async () => {},
    pipelines: { decision: pipeline },
  };
};

test('decision supports both static dialect pipelines, preserves raw probability tokens across translation, and bills usageModelKey', async () => {
  const { repo, services } = createTestGatewayServices();
  await seedDecisionUpstream(repo.upstreams, 'up_s1', 1, 'dec-s1', 'typesafe-systemone');
  await seedDecisionUpstream(repo.upstreams, 'up_oai', 2, 'dec-oai', 'openai-decisions');

  const plugin = makeDecisionPlugin(async ({ model }) => {
    if (model.decisionTarget?.protocol === 'typesafe-systemone') {
      return {
        http: httpHead(200, [['content-type', 'application/json']]),
        outcome: {
          kind: 'result',
          // Trailing decimal zero `1.0` must survive raw-number translation verbatim
          result: encoder.encode('{"model":"dec-s1-raw","answers":{"safe":{"type":"noul","noul":1.0}},"usage":{"input_tokens":42}}'),
        },
        usageModelKey: 'systemone-billed-key',
      };
    }
    return {
      http: httpHead(200, [['content-type', 'application/json']]),
      outcome: {
        kind: 'result',
        result: encoder.encode('{"model":"dec-oai-raw","answers":[{"type":"predicate","name":"safe","probability":0.50}],"usage":{"input_tokens":19}}'),
      },
      usageModelKey: 'openai-decision-billed-key',
    };
  });

  // 1. Cross-dialect: openai-decisions ingress -> typesafe-systemone upstream preserves `1.0`
  const openAIDecisionsEntry = asEntry(createDecisionHttpPipeline([plugin], 'openai-decisions'));
  const h1 = createTestHost();
  const c1 = h1.host.run(openAIDecisionsEntry, {
    'http.url': 'https://gateway.test/v1/decisions',
    'http.method': 'POST',
    'http.headers': [['content-type', 'application/json']],
    'http.body': encoder.encode(JSON.stringify({
      model: 'dec-s1',
      input: 'hello world',
      questions: [{ type: 'predicate', name: 'safe', instructions: 'is it safe?' }],
    })),
    'serve.startedAt': Date.now(),
  }, { services });
  const a1 = await c1;
  expect(a1.http?.status).toBe(200);
  const raw1 = decoder.decode(a1.http!.body as Uint8Array);
  expect(raw1).toContain('"probability":1.0');
  await h1.host.read(a1.usage!);
  h1.host.discard(c1);
  h1.host.close();
  await h1.flushBackground();
  expect(h1.errors).toEqual([]);

  // 2. Cross-dialect: typesafe-systemone ingress -> openai-decisions upstream preserves `0.50`
  const systemOneEntry = asEntry(createDecisionHttpPipeline([plugin], 'typesafe-systemone'));
  const h2 = createTestHost();
  const c2 = h2.host.run(systemOneEntry, {
    'http.url': 'https://gateway.test/v1/decisions',
    'http.method': 'POST',
    'http.headers': [['content-type', 'application/json']],
    'http.body': encoder.encode(JSON.stringify({
      model: 'dec-oai',
      state: 'hello world',
      questions: { safe: { type: 'noul', instructions: 'is it safe?' } },
    })),
    'serve.startedAt': Date.now(),
  }, { services });
  const a2 = await c2;
  expect(a2.http?.status).toBe(200);
  const raw2 = decoder.decode(a2.http!.body as Uint8Array);
  expect(raw2).toContain('"noul":0.50');
  await h2.host.read(a2.usage!);
  h2.host.discard(c2);
  h2.host.close();
  await h2.flushBackground();
  expect(h2.errors).toEqual([]);

  const usageRows = await repo.usage.listAll();
  expect(usageRows.map(r => r.modelKey).toSorted()).toEqual(['openai-decision-billed-key', 'systemone-billed-key']);
  const s1Usage = usageRows.find(r => r.modelKey === 'systemone-billed-key')!;
  expect(s1Usage.metrics).toContainEqual(expect.objectContaining({ metric: 'input_tokens', quantity: '42' }));
  const oaiUsage = usageRows.find(r => r.modelKey === 'openai-decision-billed-key')!;
  expect(oaiUsage.metrics).toContainEqual(expect.objectContaining({ metric: 'input_tokens', quantity: '19' }));

  // 3. Same-dialect pre-decoded CanonicalDecisionResponse preserves result.raw vendor extensions and raw numbers
  const rawOne = parseJSONWithRawNumbers('1.0') as JsonNumber;
  const sameDialectPredecodedPlugin = makeDecisionPlugin(async () => ({
    http: httpHead(200),
    outcome: {
      kind: 'result',
      result: {
        raw: {
          model: 'dec-s1-raw',
          answers: { safe: { type: 'noul', noul: rawOne } },
          vendor_extension: 'preserved',
        },
        model: 'dec-s1-raw',
        answers: [{ type: 'noul', name: 'safe', noul: rawOne }],
      },
    },
  }));
  const hSame = createTestHost();
  const cSame = hSame.host.run(asEntry(createDecisionHttpPipeline([sameDialectPredecodedPlugin], 'typesafe-systemone')), {
    'http.url': 'https://gateway.test/v1/decisions',
    'http.method': 'POST',
    'http.headers': [['content-type', 'application/json']],
    'http.body': encoder.encode(JSON.stringify({
      model: 'dec-s1',
      state: 'hello',
      questions: { safe: { type: 'noul', instructions: 'safe?' } },
    })),
    'serve.startedAt': Date.now(),
  }, { services });
  const aSame = await cSame;
  expect(aSame.http?.status).toBe(200);
  const rawSame = decoder.decode(aSame.http!.body as Uint8Array);
  expect(rawSame).toContain('"vendor_extension":"preserved"');
  expect(rawSame).toContain('"noul":1.0');
  await hSame.host.read(aSame.usage!);
  hSame.host.discard(cSame);
  hSame.host.close();
  await hSame.flushBackground();
  expect(hSame.errors).toEqual([]);

  // 4. Cross-dialect typesafe-systemone refusal fails over cleanly without panicking in encode
  await seedDecisionUpstream(repo.upstreams, 'up_refuse_1', 1, 'dec-refuse', 'openai-decisions');
  await seedDecisionUpstream(repo.upstreams, 'up_refuse_2', 2, 'dec-refuse', 'openai-decisions');
  const refusalSeen: string[] = [];
  const refusalPlugin = makeDecisionPlugin(async ({ upstream }) => {
    refusalSeen.push(upstream.id);
    if (upstream.id === 'up_refuse_1') {
      return {
        http: httpHead(200),
        outcome: {
          kind: 'result',
          result: encoder.encode(JSON.stringify({
            model: 'dec-oai',
            answers: [{ type: 'refusal', name: 'safe' }],
          })),
        },
      };
    }
    return {
      http: httpHead(200),
      outcome: {
        kind: 'result',
        result: {
          raw: { model: 'dec-oai', answers: [{ type: 'refusal', name: 'safe' }] },
          model: 'dec-oai',
          answers: [{ type: 'refusal', name: 'safe' }],
        },
      },
    };
  });
  const hRefuse = createTestHost();
  const cRefuse = hRefuse.host.run(asEntry(createDecisionHttpPipeline([refusalPlugin], 'typesafe-systemone')), {
    'http.url': 'https://gateway.test/v1/decisions',
    'http.method': 'POST',
    'http.headers': [['content-type', 'application/json']],
    'http.body': encoder.encode(JSON.stringify({
      model: 'dec-refuse',
      state: 'hello',
      questions: { safe: { type: 'noul', instructions: 'safe?' } },
    })),
    'serve.startedAt': Date.now(),
  }, { services });
  const aRefuse = await cRefuse;
  expect(refusalSeen).toEqual(['up_refuse_1', 'up_refuse_2']);
  expect(aRefuse.http?.status).toBe(502);
  expect(decoder.decode(aRefuse.http!.body as Uint8Array)).toContain('refusal');
  await hRefuse.host.read(aRefuse.usage!);
  hRefuse.host.discard(cRefuse);
  hRefuse.host.close();
  await hRefuse.flushBackground();
  expect(hRefuse.errors).toEqual([]);
});

test('decision fails over on invalid cross-dialect body, stamps dump.error, and preserves response canary', async () => {
  const stubs = installDumpStubs(initDumpStore, initDumpBroker);
  const apiKey = buildTestApiKey({ dumpRetentionSeconds: 3600 });
  const { repo } = createTestGatewayServices({ apiKey });
  await seedDecisionUpstream(repo.upstreams, 'up_broken', 1, 'dec-failover', 'typesafe-systemone');
  await seedDecisionUpstream(repo.upstreams, 'up_ok', 2, 'dec-failover', 'typesafe-systemone');

  const seen: string[] = [];
  const plugin = makeDecisionPlugin(async ({ upstream }) => {
    seen.push(upstream.id);
    if (upstream.id === 'up_broken') {
      return {
        http: httpHead(200),
        outcome: { kind: 'result', result: encoder.encode('{invalid-json') },
      };
    }
    return {
      http: httpHead(200),
      outcome: {
        kind: 'result',
        result: encoder.encode('{"answers":{"ok":{"type":"noul","noul":0.9}}}'),
      },
    };
  });

  const entry = asEntry(createDecisionHttpPipeline([plugin], 'openai-decisions'));
  const { services } = createTestGatewayServices({ repo, apiKey });
  const hFail = createTestHost();
  const cFail = hFail.host.run(entry, {
    'http.url': 'https://gateway.test/v1/decisions',
    'http.method': 'POST',
    'http.headers': [],
    'http.body': encoder.encode(JSON.stringify({
      model: 'dec-failover',
      input: 'hello',
      questions: [{ type: 'predicate', name: 'ok', instructions: 'ok?' }],
    })),
    'serve.startedAt': Date.now(),
  }, { services });
  const aFail = await cFail;
  expect(seen).toEqual(['up_broken', 'up_ok']);
  expect(aFail.http?.status).toBe(200);
  await hFail.host.read(aFail.usage!);
  hFail.host.discard(cFail);
  hFail.host.close();
  await hFail.flushBackground();
  expect(hFail.errors).toEqual([]);

  // Gateway error stamps dump.error('gateway')
  const dumpTasks: Promise<unknown>[] = [];
  const dump = new DumpAccumulator(
    apiKey,
    { method: 'POST', path: '/v1/decisions', headers: [], bodyByteLength: 2, streamError: null },
    new Uint8Array([123, 125]),
    Date.now(),
    p => { dumpTasks.push(p); },
    true,
    undefined,
    repo,
  );
  const { services: dumpServices } = createTestGatewayServices({ repo, apiKey, dump });
  const hErr = createTestHost();
  const cErr = hErr.host.run(entry, {
    'http.url': 'https://gateway.test/v1/decisions',
    'http.method': 'POST',
    'http.headers': [],
    'http.body': encoder.encode(JSON.stringify({
      model: 'missing-dec',
      input: 'hello',
      questions: [{ type: 'predicate', name: 'ok', instructions: 'ok?' }],
    })),
    'serve.startedAt': Date.now(),
  }, { services: dumpServices });
  const aErr = await cErr;
  expect(aErr.http?.status).toBe(404);
  hErr.host.discard(cErr);
  hErr.host.close();
  await hErr.flushBackground();
  expect(hErr.errors).toEqual([]);
  dump.finalize(404, []);
  await Promise.all(dumpTasks);
  expect(stubs.stored.at(-1)!.record.meta.error).toEqual({ kind: 'gateway' });

  // Canary on parse -> encode -> normalizeDecisionResponse
  const canary = createResponseCanary(gatewayFactsFor<'decision'>());
  const terminal = canary.space.defineStage({
    name: 'test.terminal',
    request: { needs: { model: required<UpstreamModelSnapshot>(), payload: required<CanonicalDecisionRequest>() } },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'decision'>>(),
      },
    },
    async execute() {
      return {
        http: httpHead(200),
        outcome: { kind: 'result', result: encoder.encode('{"answers":{"ok":{"type":"noul","noul":1.0}}}') },
      };
    },
  });
  const canaryPipeline = canary.space.compose('test.decision.canary', {
    entry: {
      'http.url': required<string>(),
      'http.method': required<string>(),
      'http.body': required<Uint8Array | null>(),
      'serve.startedAt': required<number>(),
      model: required<UpstreamModelSnapshot>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      [canary.key]: optional<symbol>(),
    },
    stages: [
      createParseDecisionStage('typesafe-systemone'),
      createEncodeJsonStage<'decision'>({
        name: 'decision.typesafe-systemone.encode',
        encodeResult: (result, head) => {
          if (result instanceof Uint8Array) {
            const contentType = getHeader(head.headers, 'content-type') === undefined ? 'application/json' : undefined;
            return encodedHttpResponse(head, allowsBody(head.status) ? result : null, contentType);
          }
          return jsonHttpResponse(head, renderDecisionResponse('typesafe-systemone', result));
        },
      }),
      normalizeDecisionResponse,
      canary.inject,
    ],
    ending: terminal,
  });
  const hCanary = createTestHost();
  const cCanary = hCanary.host.run(asEntry(canaryPipeline), {
    'http.url': 'https://gateway.test/v1/decisions',
    'http.method': 'POST',
    'http.body': encoder.encode(JSON.stringify({
      model: 'dec',
      state: 'hello',
      questions: { ok: { type: 'noul', instructions: 'ok?' } },
    })),
    'serve.startedAt': Date.now(),
    model: stubUpstreamModelSnapshot({
      id: 'dec',
      upstreamModelId: 'dec',
      kind: 'decision',
      decisionTarget: { protocol: 'typesafe-systemone', path: '/v1/decisions' },
    }),
  }, { services });
  const rCanary = await cCanary;
  expect(rCanary.http?.status).toBe(200);
  assertResponseCanary(rCanary, canary.token);
  hCanary.host.discard(cCanary);
  hCanary.host.close();
  await hCanary.flushBackground();
  expect(hCanary.errors).toEqual([]);
});
