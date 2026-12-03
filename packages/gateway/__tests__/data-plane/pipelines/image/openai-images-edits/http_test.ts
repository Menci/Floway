import { describe, expect, test } from 'vitest';

import {
  createGatewayServices,
  type GatewayRequestAuth,
  type GatewayServices,
} from '../../../../../src/data-plane/pipelines/common/services.ts';
import { createOpenAIImagesEditsHttpPipeline } from '../../../../../src/data-plane/pipelines/image/openai-images-edits/http.ts';
import { createOpenAIImagesEditsOperationEntry } from '../../../../../src/data-plane/pipelines/image/openai-images-edits/operation.ts';
import { InMemoryRepo } from '../../../../repo/memory.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { asEntry, optional, required } from '@floway-dev/pipeline';
import type { OpenAIImagesEditsPayload } from '@floway-dev/protocols/openai-images';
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
    id: 'key_img_edit',
    userId: 1,
    name: 'img-edit-key',
    upstreamIds: null,
    randomizeUpstreams: false,
    dumpRetentionSeconds: null,
    openaiResponsesRetentionSeconds: 0,
  },
  user: { id: 1, username: 'admin', isAdmin: true },
};

const seedEditModel = async (repo: InMemoryRepo): Promise<void> => {
  await repo.upstreams.insertAtEnd({
    upstream: makeUpstreamRecord('up_edit', 'custom'),
    modelsWrite: {
      models: [{
        source: 'auto',
        model: stubUpstreamModel({
          id: 'gpt-image-1',
          upstreamModelId: 'gpt-image-1',
          kind: 'image',
          endpoints: { openaiImagesEdits: {} },
        }),
      }],
      cacheAction: { kind: 'set-fresh', revision: 1, fetchedAt: Date.now() },
    },
  });
};

const makeImagesEditsPlugin = (
  handler: (facts: UpstreamRequestEntry<'openaiImagesEdits'>) => {
    readonly http: HttpResponseFact | null;
    readonly outcome: UpstreamOutcome<'openaiImagesEdits'>;
    readonly usageModelKey?: string;
  },
): UpstreamPlugin => {
  const space = upstreamOperationFacts<'openaiImagesEdits'>();
  const stage = space.defineStage({
    name: 'fake:custom:images-edits',
    request: { needs: upstreamEntrySlots<'openaiImagesEdits'>() },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiImagesEdits'>>(),
        usageModelKey: optional<string>(),
      },
    },
    execute: async facts => handler(facts),
  });
  return {
    kind: 'custom',
    defaultFlags: emptyDefaultFlags,
    pipelines: {
      openaiImagesEdits: space.compose('fake:custom:openaiImagesEdits', {
        entry: upstreamEntrySlots<'openaiImagesEdits'>(),
        exit: upstreamExitSlots<'openaiImagesEdits'>(),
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

describe('openaiImagesEdits pipelines', () => {
  test('parses JSON references and multipart uploads into byte-backed MultipartFile payloads', async () => {
    const repo = new InMemoryRepo();
    await seedEditModel(repo);
    const seenPayloads: OpenAIImagesEditsPayload[] = [];
    const plugins = new Map<UpstreamKind, UpstreamPlugin>([
      ['custom', makeImagesEditsPlugin(facts => {
        seenPayloads.push(facts.payload);
        return {
          http: { status: 200, headers: [], body: null, startedAt: 10 },
          outcome: { kind: 'result', value: { created: 1, data: [{ b64_json: 'OK' }] } },
        };
      })],
    ]);

    const entry = asEntry(createOpenAIImagesEditsHttpPipeline(plugins));
    const { host, settle, errors } = createTestHostScope();

    // 1) JSON inline data URL + external URL reference.
    const jsonCall = host.run(entry, {
      'http.url': 'https://gateway.local/v1/images/edits',
      'http.method': 'POST',
      'http.headers': [['content-type', 'application/json']],
      'http.body': encoder.encode(JSON.stringify({
        model: 'gpt-image-1',
        prompt: 'add hat',
        images: [
          { image_url: 'data:image/png;base64,AAAA' },
          { file_id: 'file_123' },
        ],
      })),
      'serve.startedAt': 100,
    }, { services: makeServices(repo, plugins) });
    const jsonAnswer = await jsonCall;
    expect(jsonAnswer.http?.status).toBe(200);
    expect(seenPayloads[0]?.images).toEqual([
      { type: 'inline', reference: { image_url: 'data:image/png;base64,AAAA' } },
      { type: 'reference', reference: { file_id: 'file_123' } },
    ]);
    host.abort(jsonCall).discard();

    // 2) Multipart upload converted to pure Uint8Array MultipartFile.
    const form = new FormData();
    form.append('model', 'gpt-image-1');
    form.append('prompt', 'add sunglasses');
    form.append('image', new File([new Uint8Array([1, 2, 3])], 'cat.png', { type: 'image/png' }));
    const req = new Request('https://gateway.local/v1/images/edits', { method: 'POST', body: form });
    const multipartBytes = new Uint8Array(await req.arrayBuffer());

    const mpCall = host.run(entry, {
      'http.url': 'https://gateway.local/v1/images/edits',
      'http.method': 'POST',
      'http.headers': [['content-type', req.headers.get('content-type')!]],
      'http.body': multipartBytes,
      'serve.startedAt': 100,
    }, { services: makeServices(repo, plugins) });
    const mpAnswer = await mpCall;
    expect(mpAnswer.http?.status).toBe(200);
    expect(seenPayloads[1]?.images[0]).toEqual({
      type: 'upload',
      file: {
        name: 'cat.png',
        mediaType: 'image/png',
        bytes: new Uint8Array([1, 2, 3]),
      },
    });
    host.abort(mpCall).discard();

    // 3) Rejects unsupported content-type cleanly.
    const badCall = host.run(entry, {
      'http.url': 'https://gateway.local/v1/images/edits',
      'http.method': 'POST',
      'http.headers': [['content-type', 'text/plain']],
      'http.body': encoder.encode('hi'),
      'serve.startedAt': 100,
    }, { services: makeServices(repo, plugins) });
    const badAnswer = await badCall;
    expect(badAnswer.http?.status).toBe(400);
    expect(JSON.parse(decoder.decode(badAnswer.http?.body as Uint8Array)).error.message).toContain(
      'application/json or multipart/form-data',
    );
    host.discard(badCall);

    host.close();
    await settle();
    expect(errors).toEqual([]);
  });

  test('checked operation entry exits strictly with { http, outcome } and records usage', async () => {
    const repo = new InMemoryRepo();
    await seedEditModel(repo);
    const plugins = new Map<UpstreamKind, UpstreamPlugin>([
      ['custom', makeImagesEditsPlugin(() => ({
        http: { status: 200, headers: [], body: null, startedAt: 10 },
        outcome: {
          kind: 'result',
          value: { created: 1, data: [{ b64_json: 'EDIT' }], usage: { input_tokens: 9, output_tokens: 11 } },
        },
      }))],
    ]);

    const opEntry = createOpenAIImagesEditsOperationEntry(plugins);
    const { host, settle, errors } = createTestHostScope();

    const call = host.run(opEntry, {
      'http.headers': [],
      requestedModel: 'gpt-image-1',
      payload: {
        images: [{ type: 'upload', file: { name: 'in.png', mediaType: 'image/png', bytes: new Uint8Array([9]) } }],
        parameters: { prompt: 'brighten' },
      },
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
    expect(storedUsage[0]).toMatchObject({ keyId: 'key_img_edit', requests: 1 });
  });
});
