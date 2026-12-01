import { expect, test } from 'vitest';

import { gatewayFactsFor, type SelectedCandidate } from '../../../../../src/data-plane/pipelines/common/facts.ts';
import { createEncodeJsonStage } from '../../../../../src/data-plane/pipelines/common/stages/encode-json.ts';
import { DumpAccumulator } from '../../../../../src/dump/accumulator.ts';
import { initDumpBroker, initDumpStore } from '../../../../../src/dump/registry.ts';
import { installDumpStubs } from '../../../../dump/test-fixtures.ts';
import { buildTestApiKey, createTestGatewayServices, createTestHost, httpHead } from '../helpers.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { asEntry, optional, required } from '@floway-dev/pipeline';
import { createResponseCanary, stubUpstreamModelSnapshot, stubUpstreamSnapshot } from '@floway-dev/test-utils';
import type { UpstreamOutcome } from '@floway-dev/upstream';

test('encode-json encodes JSON results, enforces null-body statuses (204), stamps dump.error, and preserves response canary', async () => {
  const base = gatewayFactsFor<'openaiEmbeddings'>();
  const canary = createResponseCanary(base);
  const stubs = installDumpStubs(initDumpStore, initDumpBroker);
  const dumpTasks: Promise<unknown>[] = [];
  const apiKey = buildTestApiKey({ dumpRetentionSeconds: 3600 });
  const { repo } = createTestGatewayServices({ apiKey });
  const dump = new DumpAccumulator(
    apiKey,
    { method: 'POST', path: '/v1/embeddings', headers: [], bodyByteLength: 2, streamError: null },
    new Uint8Array([123, 125]),
    Date.now(),
    p => { dumpTasks.push(p); },
    false,
    undefined,
    repo,
  );
  const { services } = createTestGatewayServices({ repo, apiKey, dump });

  const runCase = async (
    name: string,
    answer: {
      http: HttpResponseFact | null;
      outcome: UpstreamOutcome<'openaiEmbeddings'>;
      candidate?: SelectedCandidate;
    },
  ) => {
    const downstream = canary.space.defineStage({
      name: `${name}.downstream`,
      request: { needs: {} },
      return: {
        provides: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
          candidate: optional<SelectedCandidate>(),
        },
      },
      async execute() {
        return answer;
      },
    });
    const pipeline = canary.space.compose(name, {
      entry: {},
      exit: {
        http: required<HttpResponseFact | null>(),
        candidate: optional<SelectedCandidate>(),
      },
      stages: [canary.assert, createEncodeJsonStage<'openaiEmbeddings'>(), canary.inject],
      ending: downstream,
    });
    const { host, errors, flushBackground } = createTestHost();
    const call = host.run(asEntry(pipeline), {}, { services });
    const result = await call;
    host.discard(call);
    host.close();
    await flushBackground();
    expect(errors).toEqual([]);
    return result;
  };

  // 1. JSON object result
  const res1 = await runCase('test.json.ok', {
    http: httpHead(200, [['x-request-id', 'req-1']]),
    outcome: {
      kind: 'result',
      result: { object: 'list', model: 'emb-3', data: [], usage: { prompt_tokens: 1, total_tokens: 1 } },
    },
  });
  expect(res1.http?.status).toBe(200);
  expect(res1.http?.body).toBeInstanceOf(Uint8Array);
  expect(JSON.parse(new TextDecoder().decode(res1.http!.body as Uint8Array))).toMatchObject({ model: 'emb-3' });

  // 2. 204 status enforces body: null
  const res204 = await runCase('test.json.204', {
    http: httpHead(204),
    outcome: {
      kind: 'result',
      result: { object: 'list', model: 'emb-3', data: [], usage: { prompt_tokens: 0, total_tokens: 0 } },
    },
  });
  expect(res204.http?.status).toBe(204);
  expect(res204.http?.body).toBeNull();

  // 3. Upstream error stamps dump.error and preserves upstream status/headers
  const resErr = await runCase('test.json.err', {
    http: httpHead(429, [['retry-after', '10']]),
    outcome: { kind: 'error', source: 'upstream', error: { message: 'slow down' } },
    candidate: {
      upstream: stubUpstreamSnapshot({ id: 'up_429', kind: 'custom' }),
      model: stubUpstreamModelSnapshot({ id: 'emb-3', upstreamModelId: 'emb-3' }),
    },
  });
  expect(resErr.http?.status).toBe(429);
  expect(resErr.http?.headers).toContainEqual(['retry-after', '10']);

  dump.finalize(429, []);
  await Promise.all(dumpTasks);
  expect(stubs.stored).toHaveLength(1);
  expect(stubs.stored[0]!.record.meta.error).toEqual({ kind: 'upstream' });
});

test('encode-json enforces strict abort-first on errors and never synthesizes 499 when unaborted', async () => {
  const base = gatewayFactsFor<'openaiEmbeddings'>();
  const stubs = installDumpStubs(initDumpStore, initDumpBroker);
  const apiKey = buildTestApiKey({ dumpRetentionSeconds: 3600 });
  const { repo } = createTestGatewayServices({ apiKey });

  const runErrorCase = async (
    name: string,
    http: HttpResponseFact | null,
    source: 'upstream' | 'local',
    aborted: boolean,
  ) => {
    const dumpTasks: Promise<unknown>[] = [];
    const dump = new DumpAccumulator(
      apiKey,
      { method: 'POST', path: '/v1/embeddings', headers: [], bodyByteLength: 2, streamError: null },
      new Uint8Array([123, 125]),
      Date.now(),
      p => { dumpTasks.push(p); },
      false,
      undefined,
      repo,
    );
    const { services } = createTestGatewayServices({ repo, apiKey, dump });
    const downstream = base.defineStage({
      name: `${name}.downstream`,
      request: { needs: {} },
      return: {
        provides: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
          candidate: optional<SelectedCandidate>(),
        },
      },
      async execute() {
        return {
          http,
          outcome: { kind: 'error', source, error: { message: `${source} error` } },
          candidate: {
            upstream: stubUpstreamSnapshot({ id: 'up_err', kind: 'custom' }),
            model: stubUpstreamModelSnapshot({ id: 'emb-3', upstreamModelId: 'emb-3' }),
          },
        };
      },
    });
    const pipeline = base.compose(name, {
      entry: {},
      exit: {
        http: required<HttpResponseFact | null>(),
        candidate: optional<SelectedCandidate>(),
      },
      stages: [createEncodeJsonStage<'openaiEmbeddings'>()],
      ending: downstream,
    });
    const { host, controller, errors, flushBackground } = createTestHost();
    if (aborted) controller.abort(new Error('client gone'));
    const call = host.run(asEntry(pipeline), {}, { services });
    const result = await call;
    host.discard(call);
    host.close();
    await flushBackground();
    expect(errors).toEqual([]);
    dump.finalize(result.http?.status ?? 500, []);
    await Promise.all(dumpTasks);
    return { result, record: stubs.stored.at(-1)!.record };
  };

  // Aborted + upstream non-2xx error -> 499, dump records failed (never upstream error)
  const abortedCase = await runErrorCase('test.json.aborted-upstream', httpHead(503), 'upstream', true);
  expect(abortedCase.result.http?.status).toBe(499);
  expect(abortedCase.record.meta.error).toEqual({ kind: 'failed', reason: 'client gone' });

  // Unaborted + local error with http: null -> 500 (never 499), dump records gateway error
  const localNull = await runErrorCase('test.json.local-null', null, 'local', false);
  expect(localNull.result.http?.status).toBe(500);
  expect(localNull.record.meta.error).toEqual({ kind: 'gateway' });

  // Unaborted + local error with 200 head -> 500 (never 499)
  const local200 = await runErrorCase('test.json.local-200', httpHead(200), 'local', false);
  expect(local200.result.http?.status).toBe(500);
  expect(local200.record.meta.error).toEqual({ kind: 'gateway' });
});

test('encode-json preserves bodyless 204/205 headers without injecting content-type on null result', async () => {
  const base = gatewayFactsFor<'anthropicMessagesCountTokens'>();
  const { services } = createTestGatewayServices();
  const downstream = base.defineStage({
    name: 'test.count-tokens.204',
    request: { needs: {} },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'anthropicMessagesCountTokens'>>(),
      },
    },
    async execute() {
      return {
        http: httpHead(204, [['x-request-id', 'req-204']]),
        outcome: { kind: 'result', result: null },
      };
    },
  });
  const pipeline = base.compose('test.json.null-204', {
    entry: {},
    exit: { http: required<HttpResponseFact | null>() },
    stages: [createEncodeJsonStage<'anthropicMessagesCountTokens'>()],
    ending: downstream,
  });

  const { host, errors, flushBackground } = createTestHost();
  const call = host.run(asEntry(pipeline), {}, { services });
  const res = await call;
  expect(res.http?.status).toBe(204);
  expect(res.http?.body).toBeNull();
  expect(res.http?.headers).toEqual([['x-request-id', 'req-204']]);
  host.discard(call);
  host.close();
  await flushBackground();
  expect(errors).toEqual([]);
});
