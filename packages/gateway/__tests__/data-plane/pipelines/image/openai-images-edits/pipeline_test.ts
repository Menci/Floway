import { expect, test } from 'vitest';

import { gatewayFactsFor } from '../../../../../src/data-plane/pipelines/common/facts.ts';
import { createOpenAIImagesEditsHttpPipeline } from '../../../../../src/data-plane/pipelines/image/openai-images-edits/http.ts';
import { createOpenAIImagesEditsOperation } from '../../../../../src/data-plane/pipelines/image/openai-images-edits/operation.ts';
import { parseOpenAIImagesEdits } from '../../../../../src/data-plane/pipelines/image/openai-images-edits/stages/parse.ts';
import { prepareOpenAIImagesEdits } from '../../../../../src/data-plane/pipelines/image/openai-images-edits/stages/prepare.ts';
import { MODEL_CATALOG_REVISION } from '../../../../../src/repo/models-cache-contract.ts';
import type { UpstreamRepo } from '../../../../../src/repo/types.ts';
import { buildCustomUpstreamRecord } from '../../../../test-utils/app.ts';
import { createTestGatewayServices, createTestHost, emptyFlagDefaults, httpHead } from '../../common/helpers.ts';
import type { HttpHeaders, HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import { asEntry, optional, required, type ManagedStream, type ProducerScope } from '@floway-dev/pipeline';
import type { OpenAIImagesEditsPayload, OpenAIImagesStreamItem } from '@floway-dev/protocols/openai-images';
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

const seedImageEditUpstream = async (upstreams: UpstreamRepo, id: string, modelId: string): Promise<void> => {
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
          endpoints: { openaiImagesEdits: {} },
          opaqueBlobCompatibilityScope: { bindToUpstream: true },
          enabledFlags: new Set(),
        },
      }],
      cacheAction: { kind: 'set-fresh', revision: MODEL_CATALOG_REVISION, fetchedAt: Date.now() },
    },
  });
};

const makeImagesEditsPlugin = (
  handler: (
    facts: {
      readonly 'http.headers': HttpHeaders;
      readonly upstream: UpstreamSnapshot;
      readonly model: UpstreamModelSnapshot;
      readonly payload: UpstreamPayload<'openaiImagesEdits'>;
    },
    scope: ProducerScope<UpstreamServices>,
  ) => Promise<{
    readonly http: HttpResponseFact | null;
    readonly outcome: UpstreamOutcome<'openaiImagesEdits'>;
    readonly usageModelKey?: string;
  }>,
): UpstreamPlugin => {
  const space = upstreamFactsFor<'openaiImagesEdits'>();
  const stage = space.defineStage({
    name: 'mock.custom.openaiImagesEdits',
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        payload: required<UpstreamPayload<'openaiImagesEdits'>>(),
      },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiImagesEdits'>>(),
        usageModelKey: optional<string>(),
      },
    },
    async execute(facts, scope) {
      return await handler(facts, scope);
    },
  });

  const pipeline = space.compose('mock.custom.openaiImagesEdits.pipeline', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModelSnapshot>(),
      payload: required<UpstreamPayload<'openaiImagesEdits'>>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiImagesEdits'>>(),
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
    pipelines: { openaiImagesEdits: pipeline },
  };
};

test('openaiImagesEdits HTTP parses multipart uploads into Uint8Array bytes and JSON inline/reference sources', async () => {
  const { repo, services } = createTestGatewayServices();
  await seedImageEditUpstream(repo.upstreams, 'up_edit', 'gpt-image-2');

  const seenPayloads: OpenAIImagesEditsPayload[] = [];
  const plugin = makeImagesEditsPlugin(async ({ payload }) => {
    seenPayloads.push(payload);
    return {
      http: httpHead(200),
      outcome: { kind: 'result', result: { data: [{ b64_json: 'ZWRpdA==' }], usage: { input_tokens: 7, output_tokens: 11 } } },
    };
  });

  const entry = asEntry(createOpenAIImagesEditsHttpPipeline([plugin]));

  // Multipart upload
  const form = new FormData();
  form.append('model', 'gpt-image-2');
  form.append('prompt', 'add hat');
  form.append('image', new File([new Uint8Array([1, 2, 3])], 'cat.png', { type: 'image/png' }));
  const formRes = new Response(form);
  const contentType = formRes.headers.get('content-type')!;
  const formBytes = new Uint8Array(await formRes.arrayBuffer());

  const h1 = createTestHost();
  const c1 = h1.host.run(entry, {
    'http.url': 'https://gateway.test/v1/images/edits',
    'http.method': 'POST',
    'http.headers': [['content-type', contentType]],
    'http.body': formBytes,
    'serve.startedAt': Date.now(),
  }, { services });
  const a1 = await c1;
  expect(a1.http?.status).toBe(200);
  await h1.host.read(a1.usage!);
  h1.host.discard(c1);
  h1.host.close();
  await h1.flushBackground();
  expect(h1.errors).toEqual([]);
  expect(seenPayloads[0]!.images[0]).toEqual({
    type: 'upload',
    file: { name: 'cat.png', mediaType: 'image/png', bytes: new Uint8Array([1, 2, 3]) },
  });

  // JSON inline + reference
  const h2 = createTestHost();
  const c2 = h2.host.run(entry, {
    'http.url': 'https://gateway.test/v1/images/edits',
    'http.method': 'POST',
    'http.headers': [['content-type', 'application/json']],
    'http.body': encoder.encode(JSON.stringify({
      model: 'gpt-image-2',
      prompt: 'blend',
      images: [
        { image_url: 'data:image/png;base64,aGk=' },
        { file_id: 'file_123' },
      ],
    })),
    'serve.startedAt': Date.now(),
  }, { services });
  const a2 = await c2;
  expect(a2.http?.status).toBe(200);
  await h2.host.read(a2.usage!);
  h2.host.discard(c2);
  h2.host.close();
  await h2.flushBackground();
  expect(h2.errors).toEqual([]);
  expect(seenPayloads[1]!.images.map(image => image.type)).toEqual(['inline', 'reference']);
});

test('openaiImagesEdits HTTP handles SSE mid-stream panic and operation entry runs cleanly with canary', async () => {
  const { repo, services } = createTestGatewayServices();
  await seedImageEditUpstream(repo.upstreams, 'up_edit', 'gpt-image-2');

  const panicPlugin = makeImagesEditsPlugin(async (_facts, scope) => ({
    http: httpHead(200),
    outcome: {
      kind: 'stream',
      stream: scope.createStream<OpenAIImagesStreamItem, ProtocolStreamError>(async function* () {
        yield { ok: true, value: { eventName: 'image_edit.partial_image', data: { type: 'image_edit.partial_image' } } };
        throw new Error('edit panic');
      }),
    },
  }));
  const httpEntry = asEntry(createOpenAIImagesEditsHttpPipeline([panicPlugin]));
  const hPanic = createTestHost();
  const cPanic = hPanic.host.run(httpEntry, {
    'http.url': 'https://gateway.test/v1/images/edits',
    'http.method': 'POST',
    'http.headers': [['content-type', 'application/json']],
    'http.body': encoder.encode(JSON.stringify({
      model: 'gpt-image-2',
      images: [{ file_id: 'file_1' }],
      stream: true,
    })),
    'serve.startedAt': Date.now(),
  }, { services });
  const aPanic = await cPanic;
  let wire = '';
  for await (const item of hPanic.host.read(aPanic.http!.body as ManagedStream<Uint8Array, HttpStreamError>)) {
    if (!item.ok) throw item.error.cause;
    wire += decoder.decode(item.value);
  }
  expect(wire).toContain('event: image_edit.partial_image');
  expect(wire).toContain('edit panic');
  await expect(hPanic.host.read(aPanic.usage!)).rejects.toThrow('edit panic');
  hPanic.host.discard(cPanic);
  hPanic.host.close();
  await hPanic.flushBackground();
  expect(hPanic.errors).toEqual([]);

  // Operation entry (scope.run)
  const opPlugin = makeImagesEditsPlugin(async () => ({
    http: httpHead(200),
    outcome: { kind: 'result', result: { data: [{ b64_json: 'b2s=' }] } },
  }));
  const operation = createOpenAIImagesEditsOperation([opPlugin]);
  const hOp = createTestHost();
  const cOp = hOp.host.run(operation, {
    'http.headers': [],
    'serve.startedAt': Date.now(),
    requestedModel: 'gpt-image-2',
    payload: {
      images: [{ type: 'upload', file: { name: 'a.png', mediaType: 'image/png', bytes: new Uint8Array([9]) } }],
      parameters: { prompt: 'edit' },
    },
  }, { services });
  const aOp = await cOp;
  expect(aOp.outcome.kind).toBe('result');
  expect(aOp.candidate?.upstream.id).toBe('up_edit');
  await hOp.host.read(aOp.usage!);
  hOp.host.discard(cOp);
  hOp.host.close();
  await hOp.flushBackground();
  expect(hOp.errors).toEqual([]);

  // Response canary
  const canary = createResponseCanary(gatewayFactsFor<'openaiImagesEdits'>());
  const terminal = canary.space.defineStage({
    name: 'test.terminal',
    request: { needs: { requestedModel: required<string>(), payload: required<OpenAIImagesEditsPayload>() } },
    return: { provides: { http: required<HttpResponseFact | null>() } },
    async execute() { return { http: httpHead(200) }; },
  });
  const canaryPipeline = canary.space.compose('test.images-edits.canary', {
    entry: {
      'http.url': required<string>(),
      'http.method': required<string>(),
      'http.headers': required<HttpHeaders>(),
      'http.body': required<Uint8Array | null>(),
      'serve.startedAt': required<number>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      [canary.key]: optional<symbol>(),
    },
    stages: [parseOpenAIImagesEdits, prepareOpenAIImagesEdits, canary.inject],
    ending: terminal,
  });
  const hCanary = createTestHost();
  const cCanary = hCanary.host.run(asEntry(canaryPipeline), {
    'http.url': 'https://gateway.test/v1/images/edits',
    'http.method': 'POST',
    'http.headers': [['content-type', 'application/json']],
    'http.body': encoder.encode(JSON.stringify({ model: 'gpt-image-2', images: [{ file_id: 'f1' }] })),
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
