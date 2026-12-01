import { expect, test } from 'vitest';

import { gatewayFactsFor } from '../../../../../src/data-plane/pipelines/common/facts.ts';
import { createOpenAIEmbeddingsHttpPipeline } from '../../../../../src/data-plane/pipelines/embedding/openai-embeddings/http.ts';
import { parseOpenAIEmbeddings } from '../../../../../src/data-plane/pipelines/embedding/openai-embeddings/stages/parse.ts';
import { DumpAccumulator } from '../../../../../src/dump/accumulator.ts';
import { initDumpBroker, initDumpStore } from '../../../../../src/dump/registry.ts';
import { MODEL_CATALOG_REVISION } from '../../../../../src/repo/models-cache-contract.ts';
import type { UpstreamRepo } from '../../../../../src/repo/types.ts';
import { installDumpStubs } from '../../../../dump/test-fixtures.ts';
import { buildCustomUpstreamRecord } from '../../../../test-utils/app.ts';
import { buildTestApiKey, createTestGatewayServices, createTestHost, emptyFlagDefaults, httpHead } from '../../common/helpers.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { asEntry, optional, required } from '@floway-dev/pipeline';
import { assertResponseCanary, createResponseCanary } from '@floway-dev/test-utils';
import {
  upstreamFactsFor,
  type UpstreamModel,
  type UpstreamModelSnapshot,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamPlugin,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const seedEmbeddingUpstream = async (
  upstreams: UpstreamRepo,
  id: string,
  sortOrder: number,
  modelId: string,
  endpoints: UpstreamModel['endpoints'] = { openaiEmbeddings: {} },
  kind: UpstreamModel['kind'] = 'embedding',
): Promise<void> => {
  await upstreams.insert({
    upstream: buildCustomUpstreamRecord({ id, sortOrder }),
    modelsWrite: {
      models: [{
        source: 'manual',
        model: {
          id: modelId,
          upstreamModelId: `upstream-${modelId}`,
          kind,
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

const makeEmbeddingsPlugin = (
  handler: (facts: {
    readonly upstream: UpstreamSnapshot;
    readonly model: UpstreamModelSnapshot;
    readonly payload: UpstreamPayload<'openaiEmbeddings'>;
  }) => Promise<{
    readonly http: HttpResponseFact | null;
    readonly outcome: UpstreamOutcome<'openaiEmbeddings'>;
    readonly usageModelKey?: string;
  }>,
): UpstreamPlugin => {
  const space = upstreamFactsFor<'openaiEmbeddings'>();
  const stage = space.defineStage({
    name: 'mock.custom.openaiEmbeddings',
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        payload: required<UpstreamPayload<'openaiEmbeddings'>>(),
      },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
        usageModelKey: optional<string>(),
      },
    },
    async execute(facts) {
      return await handler(facts);
    },
  });

  const pipeline = space.compose('mock.custom.openaiEmbeddings.pipeline', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModelSnapshot>(),
      payload: required<UpstreamPayload<'openaiEmbeddings'>>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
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
    pipelines: { openaiEmbeddings: pipeline },
  };
};

test('openaiEmbeddings happy path records usage with usageModelKey, performance, and requestedModel dump', async () => {
  const stubs = installDumpStubs(initDumpStore, initDumpBroker);
  const dumpTasks: Promise<unknown>[] = [];
  const apiKey = buildTestApiKey({ dumpRetentionSeconds: 3600 });
  const { repo } = createTestGatewayServices({ apiKey });
  await seedEmbeddingUpstream(repo.upstreams, 'up_emb', 1, 'text-embedding-3-small');

  const body = encoder.encode(JSON.stringify({ model: 'text-embedding-3-small', input: 'hello' }));
  const dump = new DumpAccumulator(
    apiKey,
    { method: 'POST', path: '/v1/embeddings', headers: [], bodyByteLength: body.byteLength, streamError: null },
    body,
    Date.now(),
    p => { dumpTasks.push(p); },
    false,
    undefined,
    repo,
  );
  const { services } = createTestGatewayServices({ repo, apiKey, dump });

  const plugin = makeEmbeddingsPlugin(async () => ({
    http: httpHead(200, [['x-upstream-trace', 'emb-1']]),
    outcome: {
      kind: 'result',
      result: {
        object: 'list',
        data: [{ object: 'embedding', index: 0, embedding: [0.1, 0.2] }],
        usage: { prompt_tokens: 42, total_tokens: 42 },
      },
    },
    usageModelKey: 'billed-embedding-key',
  }));

  const entry = asEntry(createOpenAIEmbeddingsHttpPipeline([plugin]));
  const { host, errors, flushBackground } = createTestHost();
  const call = host.run(entry, {
    'http.url': 'https://gateway.test/v1/embeddings',
    'http.method': 'POST',
    'http.headers': [['content-type', 'application/json']],
    'http.body': body,
    'serve.startedAt': Date.now(),
  }, { services });

  const answer = await call;
  expect(answer.http?.status).toBe(200);
  expect(answer.candidate?.upstream.id).toBe('up_emb');
  expect(answer.http?.body).toBeInstanceOf(Uint8Array);
  expect(JSON.parse(decoder.decode(answer.http!.body as Uint8Array))).toMatchObject({
    object: 'list',
    usage: { prompt_tokens: 42, total_tokens: 42 },
  });

  const observed = await host.read(answer.usage!);
  expect(observed.kind).toBe('observed');
  host.discard(call);
  host.close();
  await flushBackground();
  expect(errors).toEqual([]);

  const usageRows = await repo.usage.listAll();
  expect(usageRows).toHaveLength(1);
  expect(usageRows[0]!.modelKey).toBe('billed-embedding-key');
  expect(usageRows[0]!.metrics).toContainEqual(expect.objectContaining({ metric: 'input_tokens', quantity: '42' }));

  const perfRows = await repo.performance.listAll();
  expect(perfRows).toHaveLength(1);
  expect(perfRows[0]!.operation).toBe('embeddings');
  expect(perfRows[0]!.requests).toBe(1);
  expect(perfRows[0]!.errorsNoOutput).toBe(0);
  expect(perfRows[0]!.errorsWithOutput).toBe(0);
  expect(perfRows[0]!.neutral).toBe(1);

  dump.finalize(200, []);
  await Promise.all(dumpTasks);
  expect(stubs.stored[0]!.record.meta.model).toBe('text-embedding-3-small');
});

test('openaiEmbeddings fails over across candidates and handles abort-first cleanly', async () => {
  const { repo, services } = createTestGatewayServices();
  await seedEmbeddingUpstream(repo.upstreams, 'up_first', 1, 'embed-model');
  await seedEmbeddingUpstream(repo.upstreams, 'up_second', 2, 'embed-model');

  const seen: string[] = [];
  const plugin = makeEmbeddingsPlugin(async ({ upstream }) => {
    seen.push(upstream.id);
    if (upstream.id === 'up_first') {
      return {
        http: httpHead(503, [['retry-after', '10']]),
        outcome: { kind: 'error', source: 'upstream', error: { error: { message: 'busy', type: 'api_error' } } },
      };
    }
    return {
      http: httpHead(200),
      outcome: { kind: 'result', result: { data: [], usage: { prompt_tokens: 5 } } },
    };
  });

  const entry = asEntry(createOpenAIEmbeddingsHttpPipeline([plugin]));
  const { host, errors, flushBackground } = createTestHost();
  const call = host.run(entry, {
    'http.url': 'https://gateway.test/v1/embeddings',
    'http.method': 'POST',
    'http.headers': [['content-type', 'application/json']],
    'http.body': encoder.encode(JSON.stringify({ model: 'embed-model', input: 'hi' })),
    'serve.startedAt': Date.now(),
  }, { services });

  const answer = await call;
  expect(seen).toEqual(['up_first', 'up_second']);
  expect(answer.http?.status).toBe(200);
  expect(answer.candidate?.upstream.id).toBe('up_second');
  await host.read(answer.usage!);
  host.discard(call);
  host.close();
  await flushBackground();
  expect(errors).toEqual([]);

  // Abort-first case
  const abortPlugin = makeEmbeddingsPlugin(async () => ({
    http: httpHead(503),
    outcome: { kind: 'error', source: 'upstream', error: { error: { message: 'cancelled', type: 'api_error' } } },
  }));
  const abortEntry = asEntry(createOpenAIEmbeddingsHttpPipeline([abortPlugin]));
  const abortedHost = createTestHost();
  abortedHost.controller.abort(new Error('client gone'));
  const abortedCall = abortedHost.host.run(abortEntry, {
    'http.url': 'https://gateway.test/v1/embeddings',
    'http.method': 'POST',
    'http.headers': [],
    'http.body': encoder.encode(JSON.stringify({ model: 'embed-model', input: 'hi' })),
    'serve.startedAt': Date.now(),
  }, { services });
  const abortedAnswer = await abortedCall;
  expect(abortedAnswer.http?.status).toBe(499);
  abortedHost.host.discard(abortedCall);
  abortedHost.host.close();
  await abortedHost.flushBackground();
  expect(abortedHost.errors).toEqual([]);
});

test('openaiEmbeddings rejects invalid requests, missing models, and preserves response canary on parse', async () => {
  const { repo, services } = createTestGatewayServices();
  await seedEmbeddingUpstream(repo.upstreams, 'up_chat_only', 1, 'chat-only', { openaiChatCompletions: {} }, 'chat');

  const plugin = makeEmbeddingsPlugin(async () => {
    throw new Error('should not dispatch');
  });
  const entry = asEntry(createOpenAIEmbeddingsHttpPipeline([plugin]));

  const runReq = async (raw: string) => {
    const { host, errors, flushBackground } = createTestHost();
    const call = host.run(entry, {
      'http.url': 'https://gateway.test/v1/embeddings',
      'http.method': 'POST',
      'http.headers': [],
      'http.body': encoder.encode(raw),
      'serve.startedAt': Date.now(),
    }, { services });
    const answer = await call;
    host.discard(call);
    host.close();
    await flushBackground();
    expect(errors).toEqual([]);
    return answer;
  };

  expect((await runReq('{bad-json')).http?.status).toBe(400);
  expect((await runReq(JSON.stringify({ model: 'missing-model', input: 'hi' }))).http?.status).toBe(404);
  expect((await runReq(JSON.stringify({ model: 'chat-only', input: 'hi' }))).http?.status).toBe(400);

  // Canary verification for parseOpenAIEmbeddings
  const canary = createResponseCanary(gatewayFactsFor<'openaiEmbeddings'>());
  const terminal = canary.space.defineStage({
    name: 'test.terminal',
    request: { needs: { requestedModel: required<string>(), payload: required<UpstreamPayload<'openaiEmbeddings'>>() } },
    return: { provides: { http: required<HttpResponseFact | null>() } },
    async execute() {
      return { http: httpHead(200) };
    },
  });
  const canaryPipeline = canary.space.compose('test.embeddings.parse.canary', {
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
    stages: [parseOpenAIEmbeddings, canary.inject],
    ending: terminal,
  });
  const { host, errors, flushBackground } = createTestHost();
  const call = host.run(asEntry(canaryPipeline), {
    'http.url': 'https://gateway.test/v1/embeddings',
    'http.method': 'POST',
    'http.body': encoder.encode(JSON.stringify({ model: 'embed-model', input: 'hi' })),
    'serve.startedAt': Date.now(),
  }, { services });
  const res = await call;
  expect(res.http?.status).toBe(200);
  assertResponseCanary(res, canary.token);
  host.discard(call);
  host.close();
  await flushBackground();
  expect(errors).toEqual([]);
});
