import { describe, expect, test } from 'vitest';

import {
  createGatewayServices,
  type GatewayRequestAuth,
  type GatewayServices,
} from '../../../../../src/data-plane/pipelines/common/services.ts';
import { createOpenAIAudioTranscriptionsHttpPipeline } from '../../../../../src/data-plane/pipelines/transcription/openai-audio-transcriptions/http.ts';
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
import type { OpenAIAudioTranscriptionStreamItem } from '@floway-dev/protocols/openai-audio';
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
    id: 'key_audio',
    userId: 1,
    name: 'audio-key',
    upstreamIds: null,
    randomizeUpstreams: false,
    dumpRetentionSeconds: null,
    openaiResponsesRetentionSeconds: 0,
  },
  user: { id: 1, username: 'admin', isAdmin: true },
};

const seedAudioModel = async (repo: InMemoryRepo): Promise<void> => {
  await repo.upstreams.insertAtEnd({
    upstream: makeUpstreamRecord('up_audio', 'custom'),
    modelsWrite: {
      models: [{
        source: 'auto',
        model: stubUpstreamModel({
          id: 'gpt-4o-transcribe',
          upstreamModelId: 'gpt-4o-transcribe',
          kind: 'transcription',
          endpoints: { openaiAudioTranscriptions: {} },
        }),
      }],
      cacheAction: { kind: 'set-fresh', revision: 1, fetchedAt: Date.now() },
    },
  });
};

const makeAudioPlugin = (
  handler: (
    facts: UpstreamRequestEntry<'openaiAudioTranscriptions'>,
    scope: ProducerScope<UpstreamServices>,
  ) => {
    readonly http: HttpResponseFact | null;
    readonly outcome: UpstreamOutcome<'openaiAudioTranscriptions'>;
    readonly usageModelKey?: string;
  },
): UpstreamPlugin => {
  const space = upstreamOperationFacts<'openaiAudioTranscriptions'>();
  const stage = space.defineStage({
    name: 'fake:custom:audio-transcriptions',
    request: { needs: upstreamEntrySlots<'openaiAudioTranscriptions'>() },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiAudioTranscriptions'>>(),
        usageModelKey: optional<string>(),
      },
    },
    execute: async (facts, scope) => handler(facts, scope),
  });
  return {
    kind: 'custom',
    defaultFlags: emptyDefaultFlags,
    pipelines: {
      openaiAudioTranscriptions: space.compose('fake:custom:openaiAudioTranscriptions', {
        entry: upstreamEntrySlots<'openaiAudioTranscriptions'>(),
        exit: upstreamExitSlots<'openaiAudioTranscriptions'>(),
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

const buildMultipartRequest = async (fields: Record<string, string | File>) => {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    form.append(key, value);
  }
  const req = new Request('https://gateway.local/v1/audio/transcriptions', { method: 'POST', body: form });
  return {
    contentType: req.headers.get('content-type')!,
    body: new Uint8Array(await req.arrayBuffer()),
  };
};

describe('openaiAudioTranscriptions HTTP pipeline', () => {
  test('handles token-split JSON, duration JSON, and plain-text scalar responses', async () => {
    const repo = new InMemoryRepo();
    await seedAudioModel(repo);
    const responses: Array<{ contentType: string; body: Uint8Array }> = [
      {
        contentType: 'application/json',
        body: encoder.encode(JSON.stringify({
          text: 'hello',
          usage: {
            type: 'tokens',
            input_tokens: 100,
            output_tokens: 20,
            total_tokens: 120,
            input_token_details: { text_tokens: 30, audio_tokens: 70 },
          },
        })),
      },
      {
        contentType: 'application/json',
        body: encoder.encode(JSON.stringify({ text: 'world', duration: 12.5 })),
      },
      {
        contentType: 'text/plain; charset=utf-8',
        body: encoder.encode('plain transcript'),
      },
    ];
    let index = 0;

    const plugins = new Map<UpstreamKind, UpstreamPlugin>([
      ['custom', makeAudioPlugin(() => {
        const next = responses[index++]!;
        return {
          http: { status: 200, headers: [['content-type', next.contentType]], body: null, startedAt: 10 },
          outcome: { kind: 'result', value: next.body },
        };
      })],
    ]);

    const entry = asEntry(createOpenAIAudioTranscriptionsHttpPipeline(plugins));
    const { host, settle, errors } = createTestHostScope();
    const upload = await buildMultipartRequest({
      model: 'gpt-4o-transcribe',
      file: new File([new Uint8Array([1, 2])], 'clip.wav', { type: 'audio/wav' }),
    });

    // 1) Token-split JSON usage.
    const c1 = host.run(entry, {
      'http.url': 'https://gateway.local/v1/audio/transcriptions',
      'http.method': 'POST',
      'http.headers': [['content-type', upload.contentType]],
      'http.body': upload.body,
      'serve.startedAt': 100,
    }, { services: makeServices(repo, plugins) });
    const a1 = await c1;
    expect(a1.http?.status).toBe(200);
    const u1 = await host.read(a1.usage!);
    expect(u1[0]?.measurement?.quantities).toEqual({
      input_tokens: '30',
      input_audio_tokens: '70',
      output_tokens: '20',
    });
    host.abort(c1).discard();

    // 2) Whisper top-level duration usage.
    const c2 = host.run(entry, {
      'http.url': 'https://gateway.local/v1/audio/transcriptions',
      'http.method': 'POST',
      'http.headers': [['content-type', upload.contentType]],
      'http.body': upload.body,
      'serve.startedAt': 100,
    }, { services: makeServices(repo, plugins) });
    const a2 = await c2;
    const u2 = await host.read(a2.usage!);
    expect(u2[0]?.measurement?.quantities).toEqual({ input_audio_seconds: '12.5' });
    host.abort(c2).discard();

    // 3) Plain text preserves content-type & raw bytes with request-only usage.
    const c3 = host.run(entry, {
      'http.url': 'https://gateway.local/v1/audio/transcriptions',
      'http.method': 'POST',
      'http.headers': [['content-type', upload.contentType]],
      'http.body': upload.body,
      'serve.startedAt': 100,
    }, { services: makeServices(repo, plugins) });
    const a3 = await c3;
    expect(a3.http?.headers).toContainEqual(['content-type', 'text/plain; charset=utf-8']);
    expect(decoder.decode(a3.http?.body as Uint8Array)).toBe('plain transcript');
    const u3 = await host.read(a3.usage!);
    expect(u3[0]?.measurement?.quantities).toEqual({});
    host.abort(c3).discard();

    host.close();
    await settle();
    expect(errors).toEqual([]);

    const perf = await repo.performance.listAll();
    expect(perf[0]).toMatchObject({ operation: 'audio_transcription', neutral: 3 });
  });

  test('streams SSE transcription events, measures done usage, and catches mid-stream panic cleanly', async () => {
    const repo = new InMemoryRepo();
    await seedAudioModel(repo);
    const upload = await buildMultipartRequest({
      model: 'gpt-4o-transcribe',
      stream: 'true',
      file: new File([new Uint8Array([1, 2])], 'clip.wav', { type: 'audio/wav' }),
    });

    // 1) Normal streaming completion with duration usage.
    const okPlugins = new Map<UpstreamKind, UpstreamPlugin>([
      ['custom', makeAudioPlugin((_facts, scope) => ({
        http: { status: 200, headers: [], body: null, startedAt: 10 },
        outcome: {
          kind: 'stream',
          stream: scope.createStream<OpenAIAudioTranscriptionStreamItem, ProtocolStreamError<HttpStreamError>>(async function* () {
            yield { ok: true, value: { data: { type: 'transcript.text.delta', delta: 'hi ' } } };
            yield {
              ok: true,
              value: {
                data: {
                  type: 'transcript.text.done',
                  text: 'hi there',
                  usage: { type: 'duration', seconds: 4 },
                },
              },
            };
          }),
        },
      }))],
    ]);

    const okEntry = asEntry(createOpenAIAudioTranscriptionsHttpPipeline(okPlugins));
    const okHost = createTestHostScope();
    const okCall = okHost.host.run(okEntry, {
      'http.url': 'https://gateway.local/v1/audio/transcriptions',
      'http.method': 'POST',
      'http.headers': [['content-type', upload.contentType]],
      'http.body': upload.body,
      'serve.startedAt': 100,
    }, { services: makeServices(repo, okPlugins) });
    const okAnswer = await okCall;

    const okCollected = await collectManagedStream(
      okHost.host,
      okAnswer.http!.body as ManagedStream<Uint8Array, HttpStreamError>,
    );
    expect(okCollected.ok).toBe(true);
    const wire = okCollected.items.map(chunk => decoder.decode(chunk)).join('');
    expect(wire).toContain('transcript.text.delta');
    expect(wire).toContain('transcript.text.done');

    const usage = await okHost.host.read(okAnswer.usage!);
    expect(usage[0]?.measurement?.quantities).toEqual({ input_audio_seconds: '4' });
    okHost.host.abort(okCall).discard();
    okHost.host.close();
    await okHost.settle();
    expect(okHost.errors).toEqual([]);

    // 2) Mid-stream panic caught cleanly inside outermost HTTP encode.
    const panicPlugins = new Map<UpstreamKind, UpstreamPlugin>([
      ['custom', makeAudioPlugin((_facts, scope) => ({
        http: { status: 200, headers: [], body: null, startedAt: 10 },
        outcome: {
          kind: 'stream',
          stream: scope.createStream<OpenAIAudioTranscriptionStreamItem, ProtocolStreamError<HttpStreamError>>(async function* () {
            yield { ok: true, value: { data: { type: 'transcript.text.delta', delta: 'part' } } };
            throw new Error('transcription stream exploded');
          }),
        },
      }))],
    ]);

    const panicEntry = asEntry(createOpenAIAudioTranscriptionsHttpPipeline(panicPlugins));
    const panicHost = createTestHostScope();
    const panicCall = panicHost.host.run(panicEntry, {
      'http.url': 'https://gateway.local/v1/audio/transcriptions',
      'http.method': 'POST',
      'http.headers': [['content-type', upload.contentType]],
      'http.body': upload.body,
      'serve.startedAt': 100,
    }, { services: makeServices(repo, panicPlugins) });
    const panicAnswer = await panicCall;

    const panicCollected = await collectManagedStream(
      panicHost.host,
      panicAnswer.http!.body as ManagedStream<Uint8Array, HttpStreamError>,
    );
    expect(panicCollected.ok).toBe(true);
    expect(panicCollected.items.map(chunk => decoder.decode(chunk)).join('')).toContain(
      'transcription stream exploded',
    );
    panicHost.host.abort(panicCall).discard();
    panicHost.host.close();
    await panicHost.settle();
  });
});
