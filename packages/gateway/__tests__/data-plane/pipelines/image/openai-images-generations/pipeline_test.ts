import { expect, test } from 'vitest';

import { gatewayFactsFor } from '../../../../../src/data-plane/pipelines/common/facts.ts';
import { createOpenAIImagesGenerationsHttpPipeline } from '../../../../../src/data-plane/pipelines/image/openai-images-generations/http.ts';
import { createOpenAIImagesGenerationsOperation } from '../../../../../src/data-plane/pipelines/image/openai-images-generations/operation.ts';
import { parseOpenAIImagesGenerations } from '../../../../../src/data-plane/pipelines/image/openai-images-generations/stages/parse.ts';
import { prepareOpenAIImagesGenerations } from '../../../../../src/data-plane/pipelines/image/openai-images-generations/stages/prepare.ts';
import { DumpAccumulator } from '../../../../../src/dump/accumulator.ts';
import { initDumpBroker, initDumpStore } from '../../../../../src/dump/registry.ts';
import { MODEL_CATALOG_REVISION } from '../../../../../src/repo/models-cache-contract.ts';
import type { UpstreamRepo } from '../../../../../src/repo/types.ts';
import { installDumpStubs } from '../../../../dump/test-fixtures.ts';
import { buildCustomUpstreamRecord } from '../../../../test-utils/app.ts';
import { buildTestApiKey, createTestGatewayServices, createTestHost, emptyFlagDefaults, httpHead } from '../../common/helpers.ts';
import type { HttpHeaders, HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import { asEntry, optional, required, type ManagedStream, type ProducerScope } from '@floway-dev/pipeline';
import type { OpenAIImagesStreamItem } from '@floway-dev/protocols/openai-images';
import { assertResponseCanary, createResponseCanary } from '@floway-dev/test-utils';
import {
  upstreamFactsFor,
  type ProtocolStreamError,
  type UpstreamModelSnapshot,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamPlugin,
  type UpstreamServices,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const seedImageUpstream = async (upstreams: UpstreamRepo, id: string, modelId: string): Promise<void> => {
  await upstreams.insert({
    upstream: buildCustomUpstreamRecord({ id, sortOrder: 1 }),
    modelsWrite: {
      models: [{
        source: 'manual',
        model: {
          id: modelId,
          upstreamModelId: modelId,
          kind: 'image',
          limits: {},
          endpoints: { openaiImagesGenerations: {} },
          opaqueBlobCompatibilityScope: { bindToUpstream: true },
          enabledFlags: new Set(),
        },
      }],
      cacheAction: { kind: 'set-fresh', revision: MODEL_CATALOG_REVISION, fetchedAt: Date.now() },
    },
  });
};

const makeImagesGenerationsPlugin = (
  handler: (
    facts: {
      readonly 'http.headers': HttpHeaders;
      readonly upstream: UpstreamSnapshot;
      readonly model: UpstreamModelSnapshot;
      readonly payload: UpstreamPayload<'openaiImagesGenerations'>;
    },
    scope: ProducerScope<UpstreamServices>,
  ) => Promise<{
    readonly http: HttpResponseFact | null;
    readonly outcome: UpstreamOutcome<'openaiImagesGenerations'>;
    readonly usageModelKey?: string;
  }>,
): UpstreamPlugin => {
  const space = upstreamFactsFor<'openaiImagesGenerations'>();
  const stage = space.defineStage({
    name: 'mock.custom.openaiImagesGenerations',
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        payload: required<UpstreamPayload<'openaiImagesGenerations'>>(),
      },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiImagesGenerations'>>(),
        usageModelKey: optional<string>(),
      },
    },
    async execute(facts, scope) {
      return await handler(facts, scope);
    },
  });

  const pipeline = space.compose('mock.custom.openaiImagesGenerations.pipeline', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModelSnapshot>(),
      payload: required<UpstreamPayload<'openaiImagesGenerations'>>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiImagesGenerations'>>(),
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
    pipelines: { openaiImagesGenerations: pipeline },
  };
};

const drainStream = async (
  host: ReturnType<typeof createTestHost>['host'],
  body: ManagedStream<Uint8Array, HttpStreamError>,
): Promise<string> => {
  let text = '';
  for await (const item of host.read(body)) {
    if (!item.ok) throw item.error.cause;
    text += decoder.decode(item.value);
  }
  return text;
};

test('openaiImagesGenerations HTTP handles JSON results and records modality usage', async () => {
  const { repo, services } = createTestGatewayServices();
  await seedImageUpstream(repo.upstreams, 'up_img', 'gpt-image-1');

  const plugin = makeImagesGenerationsPlugin(async () => ({
    http: httpHead(200),
    outcome: {
      kind: 'result',
      result: {
        data: [{ b64_json: 'aGk=' }],
        usage: {
          input_tokens: 15,
          input_tokens_details: { text_tokens: 10, image_tokens: 5 },
          output_tokens: 100,
          output_tokens_details: { image_tokens: 100 },
        },
      },
    },
  }));

  const entry = asEntry(createOpenAIImagesGenerationsHttpPipeline([plugin]));
  const { host, errors, flushBackground } = createTestHost();
  const call = host.run(entry, {
    'http.url': 'https://gateway.test/v1/images/generations',
    'http.method': 'POST',
    'http.headers': [['content-type', 'application/json']],
    'http.body': encoder.encode(JSON.stringify({ model: 'gpt-image-1', prompt: 'a cat' })),
    'serve.startedAt': Date.now(),
  }, { services });

  const answer = await call;
  expect(answer.http?.status).toBe(200);
  expect(JSON.parse(decoder.decode(answer.http!.body as Uint8Array))).toMatchObject({ data: [{ b64_json: 'aGk=' }] });
  await host.read(answer.usage!);
  host.discard(call);
  host.close();
  await flushBackground();
  expect(errors).toEqual([]);

  const usageRows = await repo.usage.listAll();
  expect(usageRows).toHaveLength(1);
  expect(usageRows[0]!.metrics).toContainEqual(expect.objectContaining({ metric: 'input_image_tokens', quantity: '5' }));
  expect(usageRows[0]!.metrics).toContainEqual(expect.objectContaining({ metric: 'output_image_tokens', quantity: '100' }));
});

test('openaiImagesGenerations HTTP handles 204 stream discard and mid-stream panic SSE frame', async () => {
  const stubs = installDumpStubs(initDumpStore, initDumpBroker);
  const apiKey = buildTestApiKey({ dumpRetentionSeconds: 3600 });
  const { repo } = createTestGatewayServices({ apiKey });
  await seedImageUpstream(repo.upstreams, 'up_img', 'gpt-image-1');

  // 204 discards stream before wrapStream
  let discarded = false;
  const plugin204 = makeImagesGenerationsPlugin(async (_facts, scope) => ({
    http: httpHead(204),
    outcome: {
      kind: 'stream',
      stream: scope.createStream<OpenAIImagesStreamItem, ProtocolStreamError>(async function* () {
        try {
          yield { ok: true, value: { eventName: 'image_generation.partial_image', data: { type: 'image_generation.partial_image' } } };
        } finally {
          discarded = true;
        }
      }),
    },
  }));
  const entry204 = asEntry(createOpenAIImagesGenerationsHttpPipeline([plugin204]));
  const { services: services204 } = createTestGatewayServices({ repo, apiKey });
  const h204 = createTestHost();
  const c204 = h204.host.run(entry204, {
    'http.url': 'https://gateway.test/v1/images/generations',
    'http.method': 'POST',
    'http.headers': [],
    'http.body': encoder.encode(JSON.stringify({ model: 'gpt-image-1', prompt: 'a cat', stream: true })),
    'serve.startedAt': Date.now(),
  }, { services: services204 });
  const a204 = await c204;
  expect(a204.http?.status).toBe(204);
  expect(a204.http?.body).toBeNull();
  h204.host.discard(c204);
  h204.host.close();
  await h204.flushBackground();
  expect(h204.errors).toEqual([]);
  expect(discarded).toBe(true);

  // Mid-stream panic emits OpenAI internal error SSE frame and stamps dump.failed
  const dumpTasks: Promise<unknown>[] = [];
  const dump = new DumpAccumulator(
    apiKey,
    { method: 'POST', path: '/v1/images/generations', headers: [], bodyByteLength: 2, streamError: null },
    new Uint8Array([123, 125]),
    Date.now(),
    p => { dumpTasks.push(p); },
    true,
    undefined,
    repo,
  );
  const { services: panicServices } = createTestGatewayServices({ repo, apiKey, dump });
  const panicPlugin = makeImagesGenerationsPlugin(async (_facts, scope) => ({
    http: httpHead(200),
    outcome: {
      kind: 'stream',
      stream: scope.createStream<OpenAIImagesStreamItem, ProtocolStreamError>(async function* () {
        yield { ok: true, value: { eventName: 'image_generation.partial_image', data: { type: 'image_generation.partial_image', b64_json: 'YQ==' } } };
        throw new Error('image stream crashed');
      }),
    },
  }));
  const panicEntry = asEntry(createOpenAIImagesGenerationsHttpPipeline([panicPlugin]));
  const hPanic = createTestHost();
  const cPanic = hPanic.host.run(panicEntry, {
    'http.url': 'https://gateway.test/v1/images/generations',
    'http.method': 'POST',
    'http.headers': [],
    'http.body': encoder.encode(JSON.stringify({ model: 'gpt-image-1', prompt: 'a cat', stream: true })),
    'serve.startedAt': Date.now(),
  }, { services: panicServices });
  const aPanic = await cPanic;
  expect(aPanic.http?.status).toBe(200);
  const wire = await drainStream(hPanic.host, aPanic.http!.body as ManagedStream<Uint8Array, HttpStreamError>);
  expect(wire).toContain('event: image_generation.partial_image');
  expect(wire).toContain('image stream crashed');
  expect(wire).toContain('"type":"internal_error"');
  await expect(hPanic.host.read(aPanic.usage!)).rejects.toThrow('image stream crashed');
  hPanic.host.discard(cPanic);
  hPanic.host.close();
  await hPanic.flushBackground();
  expect(hPanic.errors).toEqual([]);

  dump.finalize(200, [['content-type', 'text/event-stream']]);
  await Promise.all(dumpTasks);
  expect(stubs.stored.at(-1)!.record.meta.error).toEqual({ kind: 'failed', reason: 'image stream crashed' });

  // Malformed non-error SSE object wraps into OpenAI internal error payload instead of emitting verbatim
  const malformedErrPlugin = makeImagesGenerationsPlugin(async (_facts, scope) => ({
    http: httpHead(200),
    outcome: {
      kind: 'stream',
      stream: scope.createStream<OpenAIImagesStreamItem, ProtocolStreamError>(async function* () {
        yield {
          ok: false,
          error: { kind: 'protocol', event: { foo: 'bar' }, cause: new Error('malformed image event') },
        };
      }),
    },
  }));
  const hMalformed = createTestHost();
  const cMalformed = hMalformed.host.run(asEntry(createOpenAIImagesGenerationsHttpPipeline([malformedErrPlugin])), {
    'http.url': 'https://gateway.test/v1/images/generations',
    'http.method': 'POST',
    'http.headers': [],
    'http.body': encoder.encode(JSON.stringify({ model: 'gpt-image-1', prompt: 'a cat', stream: true })),
    'serve.startedAt': Date.now(),
  }, { services: services204 });
  const aMalformed = await cMalformed;
  const malformedWire = await drainStream(hMalformed.host, aMalformed.http!.body as ManagedStream<Uint8Array, HttpStreamError>);
  expect(malformedWire).not.toContain('"foo":"bar"');
  expect(malformedWire).toContain('"type":"internal_error"');
  expect(malformedWire).toContain('malformed image event');
  await hMalformed.host.read(aMalformed.usage!);
  hMalformed.host.discard(cMalformed);
  hMalformed.host.close();
  await hMalformed.flushBackground();
  expect(hMalformed.errors).toEqual([]);
});

test('openaiImagesGenerations operation entry runs without fake HTTP url/method/body and preserves response canary', async () => {
  const { repo, services } = createTestGatewayServices();
  await seedImageUpstream(repo.upstreams, 'up_img', 'gpt-image-1');

  let seenHeaders: HttpHeaders | undefined;
  const plugin = makeImagesGenerationsPlugin(async ({ 'http.headers': headers }) => {
    seenHeaders = headers;
    return {
      http: httpHead(200),
      outcome: { kind: 'result', result: { data: [{ b64_json: 'b2s=' }] } },
    };
  });

  const operation = createOpenAIImagesGenerationsOperation([plugin]);
  const { host, errors, flushBackground } = createTestHost();
  const call = host.run(operation, {
    'http.headers': [['x-custom', 'preserved']],
    'serve.startedAt': Date.now(),
    payload: { model: 'gpt-image-1', prompt: 'sub-request cat' },
  }, { services });

  const answer = await call;
  expect(answer.outcome.kind).toBe('result');
  expect(answer.candidate?.upstream.id).toBe('up_img');
  expect(seenHeaders).toEqual([['x-custom', 'preserved']]);
  await host.read(answer.usage!);
  host.discard(call);
  host.close();
  await flushBackground();
  expect(errors).toEqual([]);

  // Canary on parse + prepare
  const canary = createResponseCanary(gatewayFactsFor<'openaiImagesGenerations'>());
  const terminal = canary.space.defineStage({
    name: 'test.terminal',
    request: { needs: { requestedModel: required<string>(), payload: required<UpstreamPayload<'openaiImagesGenerations'>>() } },
    return: { provides: { http: required<HttpResponseFact | null>() } },
    async execute() { return { http: httpHead(200) }; },
  });
  const canaryPipeline = canary.space.compose('test.images-gen.canary', {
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
    stages: [parseOpenAIImagesGenerations, prepareOpenAIImagesGenerations, canary.inject],
    ending: terminal,
  });
  const hCanary = createTestHost();
  const cCanary = hCanary.host.run(asEntry(canaryPipeline), {
    'http.url': 'https://gateway.test/v1/images/generations',
    'http.method': 'POST',
    'http.body': encoder.encode(JSON.stringify({ model: 'gpt-image-1', prompt: 'canary' })),
    'serve.startedAt': Date.now(),
  }, { services });
  const rCanary = await cCanary;
  expect(rCanary.http?.status).toBe(200);
  assertResponseCanary(rCanary, canary.token);
  hCanary.host.discard(cCanary);
  hCanary.host.close();
  await hCanary.flushBackground();
  expect(hCanary.errors).toEqual([]);
});
