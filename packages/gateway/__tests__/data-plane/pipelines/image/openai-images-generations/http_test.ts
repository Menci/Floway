import { describe, expect, test } from 'vitest';

import {
  createGatewayServices,
  type GatewayRequestAuth,
  type GatewayServices,
} from '../../../../../src/data-plane/pipelines/common/services.ts';
import { createOpenAIImagesGenerationsHttpPipeline } from '../../../../../src/data-plane/pipelines/image/openai-images-generations/http.ts';
import { createOpenAIImagesGenerationsOperationEntry } from '../../../../../src/data-plane/pipelines/image/openai-images-generations/operation.ts';
import { InMemoryRepo } from '../../../../repo/memory.ts';
import type { HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import {
  asEntry,
  optional,
  required,
  type ManagedStream,
  type ProducerScope,
} from '@floway-dev/pipeline';
import type { ProtocolStreamError } from '@floway-dev/protocols/common';
import type { OpenAIImagesStreamItem } from '@floway-dev/protocols/openai-images';
import {
  collectManagedStream,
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
  type UpstreamServices,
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
    id: 'key_img_gen',
    userId: 1,
    name: 'img-gen-key',
    upstreamIds: null,
    randomizeUpstreams: false,
    dumpRetentionSeconds: null,
    openaiResponsesRetentionSeconds: 0,
  },
  user: { id: 1, username: 'admin', isAdmin: true },
};

const seedImageModel = async (repo: InMemoryRepo, id = 'up_img'): Promise<void> => {
  await repo.upstreams.insertAtEnd({
    upstream: makeUpstreamRecord(id, 'custom'),
    modelsWrite: {
      models: [{
        source: 'auto',
        model: stubUpstreamModel({
          id: 'gpt-image-1',
          upstreamModelId: 'gpt-image-1',
          kind: 'image',
          endpoints: { openaiImagesGenerations: {} },
        }),
      }],
      cacheAction: { kind: 'set-fresh', revision: 1, fetchedAt: Date.now() },
    },
  });
};

const makeImagesGenPlugin = (
  handler: (
    facts: UpstreamRequestEntry<'openaiImagesGenerations'>,
    scope: ProducerScope<UpstreamServices>,
  ) => {
    readonly http: HttpResponseFact | null;
    readonly outcome: UpstreamOutcome<'openaiImagesGenerations'>;
    readonly usageModelKey?: string;
  },
): UpstreamPlugin => {
  const space = upstreamOperationFacts<'openaiImagesGenerations'>();
  const stage = space.defineStage({
    name: 'fake:custom:images-gen',
    request: { needs: upstreamEntrySlots<'openaiImagesGenerations'>() },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiImagesGenerations'>>(),
        usageModelKey: optional<string>(),
      },
    },
    execute: async (facts, scope) => handler(facts, scope),
  });
  return {
    kind: 'custom',
    defaultFlags: emptyDefaultFlags,
    pipelines: {
      openaiImagesGenerations: space.compose('fake:custom:openaiImagesGenerations', {
        entry: upstreamEntrySlots<'openaiImagesGenerations'>(),
        exit: upstreamExitSlots<'openaiImagesGenerations'>(),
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

describe('openaiImagesGenerations pipelines', () => {
  test('HTTP pipeline returns scalar JSON and records modality-split token usage', async () => {
    const repo = new InMemoryRepo();
    await seedImageModel(repo);
    const plugins = new Map<UpstreamKind, UpstreamPlugin>([
      ['custom', makeImagesGenPlugin(() => ({
        http: { status: 200, headers: [], body: null, startedAt: 10 },
        outcome: {
          kind: 'result',
          value: {
            created: 1,
            data: [{ b64_json: 'AAAA' }],
            usage: {
              input_tokens: 15,
              output_tokens: 50,
              input_tokens_details: { text_tokens: 10, image_tokens: 5 },
              output_tokens_details: { image_tokens: 50 },
            },
          },
        },
      }))],
    ]);

    const entry = asEntry(createOpenAIImagesGenerationsHttpPipeline(plugins));
    const { host, settle, errors } = createTestHostScope();

    const call = host.run(entry, {
      'http.url': 'https://gateway.local/v1/images/generations',
      'http.method': 'POST',
      'http.headers': [['content-type', 'application/json']],
      'http.body': encoder.encode(JSON.stringify({ model: 'gpt-image-1', prompt: 'a cat' })),
      'serve.startedAt': 100,
    }, { services: makeServices(repo, plugins) });
    const answer = await call;

    expect(answer.http?.status).toBe(200);
    const usageEntries = await host.read(answer.usage!);
    expect(usageEntries).toHaveLength(1);
    expect(usageEntries[0]?.measurement?.quantities).toEqual({
      input_tokens: '10',
      input_image_tokens: '5',
      output_image_tokens: '50',
    });

    host.abort(call).discard();
    host.close();
    await settle();
    expect(errors).toEqual([]);

    const storedUsage = await repo.usage.listAll();
    expect(storedUsage).toHaveLength(1);
    const perf = await repo.performance.listAll();
    expect(perf).toHaveLength(1);
    expect(perf[0]).toMatchObject({ operation: 'image_generation', neutral: 1 });
  });

  test('streaming HTTP encode catches mid-stream panic when unaborted and rethrows when aborted', async () => {
    const repo = new InMemoryRepo();
    await seedImageModel(repo);

    // 1) Unaborted mid-stream panic renders an OpenAI SSE error frame cleanly.
    const plugins = new Map<UpstreamKind, UpstreamPlugin>([
      ['custom', makeImagesGenPlugin((_facts, scope) => ({
        http: { status: 200, headers: [], body: null, startedAt: 10 },
        outcome: {
          kind: 'stream',
          stream: scope.createStream<OpenAIImagesStreamItem, ProtocolStreamError<HttpStreamError>>(async function* () {
            yield { ok: true, value: { data: { type: 'image_generation.partial_image', partial_image_index: 0 } } };
            throw new Error('boom mid-stream');
          }),
        },
      }))],
    ]);

    const entry = asEntry(createOpenAIImagesGenerationsHttpPipeline(plugins));
    const liveHost = createTestHostScope();
    const call = liveHost.host.run(entry, {
      'http.url': 'https://gateway.local/v1/images/generations',
      'http.method': 'POST',
      'http.headers': [['content-type', 'application/json']],
      'http.body': encoder.encode(JSON.stringify({ model: 'gpt-image-1', prompt: 'a cat', stream: true })),
      'serve.startedAt': 100,
    }, { services: makeServices(repo, plugins) });
    const answer = await call;

    const collected = await collectManagedStream(
      liveHost.host,
      answer.http!.body as ManagedStream<Uint8Array, HttpStreamError>,
    );
    expect(collected.ok).toBe(true);
    const wire = collected.items.map(chunk => decoder.decode(chunk)).join('');
    expect(wire).toContain('image_generation.partial_image');
    expect(wire).toContain('boom mid-stream');

    // Usage deferred rejects with the upstream panic; discarding call routes it cleanly.
    liveHost.host.abort(call).discard();
    liveHost.host.close();
    await liveHost.settle();

    // 2) Aborted mid-stream panic emits no panic SSE frame and preserves the original error.
    const abortHost = createTestHostScope();
    const abortPlugins = new Map<UpstreamKind, UpstreamPlugin>([
      ['custom', makeImagesGenPlugin((_facts, scope) => ({
        http: { status: 200, headers: [], body: null, startedAt: 10 },
        outcome: {
          kind: 'stream',
          stream: scope.createStream<OpenAIImagesStreamItem, ProtocolStreamError<HttpStreamError>>(async function* () {
            yield { ok: true, value: { data: { type: 'image_generation.partial_image', partial_image_index: 0 } } };
            abortHost.abort('client gone');
            throw new Error('post-abort bug');
          }),
        },
      }))],
    ]);

    const abortEntry = asEntry(createOpenAIImagesGenerationsHttpPipeline(abortPlugins));
    const abortCall = abortHost.host.run(abortEntry, {
      'http.url': 'https://gateway.local/v1/images/generations',
      'http.method': 'POST',
      'http.headers': [['content-type', 'application/json']],
      'http.body': encoder.encode(JSON.stringify({ model: 'gpt-image-1', prompt: 'a cat', stream: true })),
      'serve.startedAt': 100,
    }, { services: makeServices(repo, abortPlugins) });
    const abortAnswer = await abortCall;

    const abortCollected = await collectManagedStream(
      abortHost.host,
      abortAnswer.http!.body as ManagedStream<Uint8Array, HttpStreamError>,
    );
    expect(abortCollected.items.map(chunk => decoder.decode(chunk)).join('')).not.toContain('post-abort bug');

    abortHost.host.abort(abortCall).discard();
    abortHost.host.close();
    await abortHost.settle();
    expect(abortHost.errors.some(err => err instanceof Error && err.message === 'post-abort bug')).toBe(true);
  });

  test('checked operation entry exposes only { http, outcome } and still records usage', async () => {
    const repo = new InMemoryRepo();
    await seedImageModel(repo);
    const plugins = new Map<UpstreamKind, UpstreamPlugin>([
      ['custom', makeImagesGenPlugin(() => ({
        http: { status: 200, headers: [], body: null, startedAt: 10 },
        outcome: {
          kind: 'result',
          value: {
            created: 1,
            data: [{ b64_json: 'BBBB' }],
            usage: { input_tokens: 12, output_tokens: 30 },
          },
        },
      }))],
    ]);

    const opEntry = createOpenAIImagesGenerationsOperationEntry(plugins);
    const { host, settle, errors } = createTestHostScope();

    const call = host.run(opEntry, {
      'http.headers': [['x-trace', 'sub-1']],
      requestedModel: 'gpt-image-1',
      payload: { model: 'gpt-image-1', prompt: 'a dog' },
    }, { services: makeServices(repo, plugins) });
    const answer = await call;

    expect(Object.keys(answer).sort()).toEqual(['http', 'outcome']);
    expect(answer.outcome.kind).toBe('result');

    host.abort(call).discard();
    host.close();
    await settle();
    expect(errors).toEqual([]);

    const storedUsage = await repo.usage.listAll();
    expect(storedUsage).toHaveLength(1);
    expect(storedUsage[0]).toMatchObject({ keyId: 'key_img_gen', requests: 1 });
  });
});
