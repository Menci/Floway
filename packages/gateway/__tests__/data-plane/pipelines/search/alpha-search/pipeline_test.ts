import { expect, test } from 'vitest';

import { createAlphaSearchHttpPipeline } from '../../../../../src/data-plane/pipelines/search/alpha-search/http.ts';
import { alphaSearchSpace } from '../../../../../src/data-plane/pipelines/search/alpha-search/lib/facts.ts';
import { createAlphaSearchOperation } from '../../../../../src/data-plane/pipelines/search/alpha-search/operation.ts';
import { filterAlphaSearchHeaders } from '../../../../../src/data-plane/pipelines/search/alpha-search/stages/filter-headers.ts';
import { parseAlphaSearch } from '../../../../../src/data-plane/pipelines/search/alpha-search/stages/parse.ts';
import { DumpAccumulator } from '../../../../../src/dump/accumulator.ts';
import { initDumpBroker, initDumpStore } from '../../../../../src/dump/registry.ts';
import { MODEL_CATALOG_REVISION } from '../../../../../src/repo/models-cache-contract.ts';
import type { UpstreamRepo } from '../../../../../src/repo/types.ts';
import type { WebSearchBackend } from '../../../../../src/tools/web-search/types.ts';
import { installDumpStubs } from '../../../../dump/test-fixtures.ts';
import { buildCustomUpstreamRecord } from '../../../../test-utils/app.ts';
import { buildTestApiKey, createTestGatewayServices, createTestHost, emptyFlagDefaults, httpHead } from '../../common/helpers.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { asEntry, optional, required } from '@floway-dev/pipeline';
import type { JsonObject } from '@floway-dev/protocols/common';
import { assertResponseCanary, createResponseCanary } from '@floway-dev/test-utils';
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

const seedAlphaSearchUpstream = async (
  upstreams: UpstreamRepo,
  id: string,
  modelId: string,
): Promise<void> => {
  await upstreams.insert({
    upstream: buildCustomUpstreamRecord({ id, sortOrder: 1 }),
    modelsWrite: {
      models: [{
        source: 'manual',
        model: {
          id: modelId,
          upstreamModelId: modelId,
          kind: 'chat',
          limits: {},
          endpoints: { openaiResponses: {} },
          opaqueBlobCompatibilityScope: { bindToUpstream: true },
          enabledFlags: new Set(),
        },
      }],
      cacheAction: { kind: 'set-fresh', revision: MODEL_CATALOG_REVISION, fetchedAt: Date.now() },
    },
  });
};

const makeAlphaSearchPlugin = (
  handler: (facts: {
    readonly 'http.headers': HttpHeaders;
    readonly upstream: UpstreamSnapshot;
    readonly model: UpstreamModelSnapshot;
    readonly payload: UpstreamPayload<'alphaSearch'>;
  }) => Promise<{
    readonly http: HttpResponseFact | null;
    readonly outcome: UpstreamOutcome<'alphaSearch'>;
  }>,
): UpstreamPlugin => {
  const space = upstreamFactsFor<'alphaSearch'>();
  const stage = space.defineStage({
    name: 'mock.custom.alphaSearch',
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        payload: required<UpstreamPayload<'alphaSearch'>>(),
      },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'alphaSearch'>>(),
      },
    },
    async execute(facts) {
      return await handler(facts);
    },
  });

  const pipeline = space.compose('mock.custom.alphaSearch.pipeline', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModelSnapshot>(),
      payload: required<UpstreamPayload<'alphaSearch'>>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'alphaSearch'>>(),
    },
    stages: [],
    ending: stage,
  });

  return {
    kind: 'custom',
    defaultFlags: emptyFlagDefaults,
    getModels: async () => [],
    runScheduledTask: async () => {},
    pipelines: { alphaSearch: pipeline },
  };
};

test('alphaSearch HTTP handles upstream passthrough with header filtering and error dump stamping', async () => {
  const stubs = installDumpStubs(initDumpStore, initDumpBroker);
  const apiKey = buildTestApiKey({ dumpRetentionSeconds: 3600 });
  const { repo, services } = createTestGatewayServices({ apiKey });
  await seedAlphaSearchUpstream(repo.upstreams, 'up_search', 'gpt-5-codex');
  await repo.webSearchConfig.save({
    backend: 'disabled',
    tavily: { apiKey: '' },
    microsoftWebIq: { apiKey: '' },
    jina: { apiKey: '' },
    passthroughOpenAiSearch: { enabled: true, upstreamId: 'up_search', model: 'gpt-5-codex' },
  });

  let forwardedHeaders: HttpHeaders = [];
  const plugin = makeAlphaSearchPlugin(async ({ 'http.headers': headers }) => {
    forwardedHeaders = headers;
    return {
      http: httpHead(200),
      outcome: { kind: 'result', result: { encrypted_output: 'enc_1', output: 'upstream search result' } },
    };
  });

  const entry = asEntry(createAlphaSearchHttpPipeline([plugin]));
  const { host, errors, flushBackground } = createTestHost();
  const call = host.run(entry, {
    'http.url': 'https://gateway.test/v1/alpha/search',
    'http.method': 'POST',
    'http.headers': [
      ['authorization', 'Bearer secret'],
      ['x-codex-turn-metadata', 'turn-42'],
      ['x-extra', 'drop-me'],
    ],
    'http.body': encoder.encode(JSON.stringify({ commands: { search_query: [{ q: 'floway' }] } })),
    'serve.startedAt': Date.now(),
  }, { services });

  const answer = await call;
  expect(answer.http?.status).toBe(200);
  expect(forwardedHeaders).toEqual([['x-codex-turn-metadata', 'turn-42']]);
  expect(JSON.parse(decoder.decode(answer.http!.body as Uint8Array))).toEqual({
    encrypted_output: 'enc_1',
    output: 'upstream search result',
  });
  expect(await host.read(answer.usage!)).toEqual({ kind: 'observed', usage: [] });
  host.discard(call);
  host.close();
  await flushBackground();
  expect(errors).toEqual([]);

  // Upstream error stamps dump.error('upstream', upstreamId)
  const dumpTasks: Promise<unknown>[] = [];
  const dump = new DumpAccumulator(
    apiKey,
    { method: 'POST', path: '/v1/alpha/search', headers: [], bodyByteLength: 2, streamError: null },
    new Uint8Array([123, 125]),
    Date.now(),
    p => { dumpTasks.push(p); },
    true,
    undefined,
    repo,
  );
  const { services: dumpServices } = createTestGatewayServices({ repo, apiKey, dump });
  const errPlugin = makeAlphaSearchPlugin(async () => ({
    http: httpHead(502),
    outcome: { kind: 'error', source: 'upstream', error: { error: { message: 'search upstream down' } } },
  }));
  const hErr = createTestHost();
  const cErr = hErr.host.run(asEntry(createAlphaSearchHttpPipeline([errPlugin])), {
    'http.url': 'https://gateway.test/v1/alpha/search',
    'http.method': 'POST',
    'http.headers': [],
    'http.body': encoder.encode(JSON.stringify({ commands: { search_query: [{ q: 'floway' }] } })),
    'serve.startedAt': Date.now(),
  }, { services: dumpServices });
  const aErr = await cErr;
  expect(aErr.http?.status).toBe(502);
  await hErr.host.read(aErr.usage!);
  hErr.host.discard(cErr);
  hErr.host.close();
  await hErr.flushBackground();
  expect(hErr.errors).toEqual([]);
  dump.finalize(502, []);
  await Promise.all(dumpTasks);
  expect(stubs.stored.at(-1)!.record.meta.error).toEqual({ kind: 'upstream' });
  expect(stubs.stored.at(-1)!.record.meta.upstream?.id).toBe('up_search');
});

test('alphaSearch HTTP and operation handle local execution mode via services.localWebSearch, abort-first, and response canary', async () => {
  const { repo, services } = createTestGatewayServices();
  await repo.webSearchConfig.save({
    backend: 'tavily',
    tavily: { apiKey: 'test-key' },
    microsoftWebIq: { apiKey: '' },
    jina: { apiKey: '' },
    passthroughOpenAiSearch: { enabled: false, upstreamId: '', model: '' },
  });

  const mockBackend: WebSearchBackend = {
    async search(request) {
      return {
        type: 'ok',
        results: [{
          source: 'https://example.com/floway',
          title: 'Floway Docs',
          content: [{ type: 'text', text: `Result for ${request.query}` }],
        }],
      };
    },
    async fetchPage() {
      return { type: 'ok', pages: [], failures: [] };
    },
  };

  const localServices = {
    ...services,
    localWebSearch: {
      ...services.localWebSearch,
      getBackend: async () => ({ type: 'enabled' as const, backend: 'tavily' as const, impl: mockBackend }),
    },
  };

  // HTTP local mode via `into.local`
  const httpEntry = asEntry(createAlphaSearchHttpPipeline([]));
  const hLocal = createTestHost();
  const cLocal = hLocal.host.run(httpEntry, {
    'http.url': 'https://gateway.test/v1/alpha/search',
    'http.method': 'POST',
    'http.headers': [],
    'http.body': encoder.encode(JSON.stringify({ commands: { search_query: [{ q: 'floway pipeline' }] } })),
    'serve.startedAt': Date.now(),
  }, { services: localServices });
  const aLocal = await cLocal;
  expect(aLocal.http?.status).toBe(200);
  const localBody = JSON.parse(decoder.decode(aLocal.http!.body as Uint8Array)) as { encrypted_output: null; output: string };
  expect(localBody.encrypted_output).toBeNull();
  expect(localBody.output).toContain('Floway Docs');
  hLocal.host.discard(cLocal);
  hLocal.host.close();
  await hLocal.flushBackground();
  expect(hLocal.errors).toEqual([]);

  // Operation entry (scope.run) in local mode
  const operation = createAlphaSearchOperation([]);
  const hOp = createTestHost();
  const cOp = hOp.host.run(operation, {
    'http.headers': [],
    'serve.startedAt': Date.now(),
    payload: { commands: { search_query: [{ q: 'sub-request query' }] } },
  }, { services: localServices });
  const aOp = await cOp;
  expect(aOp.outcome.kind).toBe('result');
  if (aOp.outcome.kind === 'result' && !(aOp.outcome.result instanceof Uint8Array)) {
    expect(aOp.outcome.result.output).toContain('Floway Docs');
  }
  hOp.host.discard(cOp);
  hOp.host.close();
  await hOp.flushBackground();
  expect(hOp.errors).toEqual([]);

  // Abort-first in local mode returns 499
  const hAbort = createTestHost();
  hAbort.controller.abort(new Error('client cancelled search'));
  const cAbort = hAbort.host.run(httpEntry, {
    'http.url': 'https://gateway.test/v1/alpha/search',
    'http.method': 'POST',
    'http.headers': [],
    'http.body': encoder.encode(JSON.stringify({ commands: { search_query: [{ q: 'aborted' }] } })),
    'serve.startedAt': Date.now(),
  }, { services: localServices });
  const aAbort = await cAbort;
  expect(aAbort.http?.status).toBe(499);
  hAbort.host.discard(cAbort);
  hAbort.host.close();
  await hAbort.flushBackground();
  expect(hAbort.errors).toEqual([]);

  // In-flight abort in local mode: backend returns `{ type: 'error' }` while aborted -> HTTP 499 (not 200 error text)
  const hInFlightErr = createTestHost();
  const errAbortServices = {
    ...services,
    localWebSearch: {
      ...services.localWebSearch,
      getBackend: async () => ({
        type: 'enabled' as const,
        backend: 'tavily' as const,
        impl: {
          async search() {
            hInFlightErr.controller.abort(new Error('client cancelled in-flight'));
            return { type: 'error' as const, errorCode: 'unavailable' as const, message: 'aborted' };
          },
          async fetchPage() {
            return { type: 'ok' as const, pages: [], failures: [] };
          },
        },
      }),
    },
  };
  const cInFlightErr = hInFlightErr.host.run(httpEntry, {
    'http.url': 'https://gateway.test/v1/alpha/search',
    'http.method': 'POST',
    'http.headers': [],
    'http.body': encoder.encode(JSON.stringify({ commands: { search_query: [{ q: 'inflight-err' }] } })),
    'serve.startedAt': Date.now(),
  }, { services: errAbortServices });
  expect((await cInFlightErr).http?.status).toBe(499);
  hInFlightErr.host.discard(cInFlightErr);
  hInFlightErr.host.close();
  await hInFlightErr.flushBackground();
  expect(hInFlightErr.errors).toEqual([]);

  // In-flight abort in local mode: backend throws custom non-AbortError reason -> HTTP 499
  const hInFlightThrow = createTestHost();
  const customReason = new Error('custom non-abort disconnect');
  const throwAbortServices = {
    ...services,
    localWebSearch: {
      ...services.localWebSearch,
      getBackend: async () => ({
        type: 'enabled' as const,
        backend: 'tavily' as const,
        impl: {
          async search() {
            hInFlightThrow.controller.abort(customReason);
            throw customReason;
          },
          async fetchPage() {
            return { type: 'ok' as const, pages: [], failures: [] };
          },
        },
      }),
    },
  };
  const cInFlightThrow = hInFlightThrow.host.run(httpEntry, {
    'http.url': 'https://gateway.test/v1/alpha/search',
    'http.method': 'POST',
    'http.headers': [],
    'http.body': encoder.encode(JSON.stringify({ commands: { search_query: [{ q: 'inflight-throw' }] } })),
    'serve.startedAt': Date.now(),
  }, { services: throwAbortServices });
  expect((await cInFlightThrow).http?.status).toBe(499);
  hInFlightThrow.host.discard(cInFlightThrow);
  hInFlightThrow.host.close();
  await hInFlightThrow.flushBackground();
  expect(hInFlightThrow.errors).toEqual([]);

  // Partial-batch fetchPage abort in local alphaSearch: URL A succeeds, URL B fails while aborted -> HTTP 499 and zero webSearch usage
  const { repo: partialRepo, services: partialBaseServices } = createTestGatewayServices();
  await partialRepo.webSearchConfig.save({
    backend: 'tavily',
    tavily: { apiKey: 'test-key' },
    microsoftWebIq: { apiKey: '' },
    jina: { apiKey: '' },
    passthroughOpenAiSearch: { enabled: false, upstreamId: '', model: '' },
  });
  const hPartialBatch = createTestHost();
  const partialBatchServices = {
    ...partialBaseServices,
    localWebSearch: {
      ...partialBaseServices.localWebSearch,
      getBackend: async () => ({
        type: 'enabled' as const,
        backend: 'tavily' as const,
        impl: {
          async search() {
            throw new Error('search should not be called');
          },
          async fetchPage() {
            hPartialBatch.controller.abort(new Error('partial fetch batch aborted'));
            return {
              type: 'ok' as const,
              pages: [{ url: 'https://example.org/a', title: 'A', content: 'body a', truncated: false, fullContentBytes: 6 }],
              failures: [{ url: 'https://example.org/b', errorCode: 'unavailable' as const, message: 'aborted' }],
            };
          },
        },
      }),
    },
  };
  const cPartialBatch = hPartialBatch.host.run(httpEntry, {
    'http.url': 'https://gateway.test/v1/alpha/search',
    'http.method': 'POST',
    'http.headers': [],
    'http.body': encoder.encode(JSON.stringify({
      commands: { open: [{ ref_id: 'https://example.org/a' }, { ref_id: 'https://example.org/b' }] },
    })),
    'serve.startedAt': Date.now(),
  }, { services: partialBatchServices });
  expect((await cPartialBatch).http?.status).toBe(499);
  expect(await partialRepo.webSearchUsage.listAll()).toEqual([]);
  hPartialBatch.host.discard(cPartialBatch);
  hPartialBatch.host.close();
  await hPartialBatch.flushBackground();
  expect(hPartialBatch.errors).toEqual([]);

  // Canary on parseAlphaSearch + filterAlphaSearchHeaders
  const canary = createResponseCanary(alphaSearchSpace);
  const terminal = canary.space.defineStage({
    name: 'test.terminal',
    request: { needs: { 'http.headers': required<HttpHeaders>(), payload: required<JsonObject>() } },
    return: { provides: { http: required<HttpResponseFact | null>() } },
    async execute() { return { http: httpHead(200) }; },
  });
  const canaryPipeline = canary.space.compose('test.alpha-search.canary', {
    entry: {
      'http.url': required<string>(),
      'http.method': required<string>(),
      'http.headers': required<HttpHeaders>(),
      'http.body': required<Uint8Array | null>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      [canary.key]: optional<symbol>(),
    },
    stages: [parseAlphaSearch, filterAlphaSearchHeaders, canary.inject],
    ending: terminal,
  });
  const hCanary = createTestHost();
  const cCanary = hCanary.host.run(asEntry(canaryPipeline), {
    'http.url': 'https://gateway.test/v1/alpha/search',
    'http.method': 'POST',
    'http.headers': [['x-codex-turn-metadata', 'ok']],
    'http.body': encoder.encode(JSON.stringify({ commands: { search_query: [{ q: 'canary' }] } })),
  }, { services });
  const rCanary = await cCanary;
  expect(rCanary.http?.status).toBe(200);
  assertResponseCanary(rCanary, canary.token);
  hCanary.host.discard(cCanary);
  hCanary.host.close();
  await hCanary.flushBackground();
  expect(hCanary.errors).toEqual([]);
});
