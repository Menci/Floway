import { expect, test } from 'vitest';

import { gatewayFactsFor, type UsageObservation } from '../../../../../src/data-plane/pipelines/common/facts.ts';
import { createComputeUsageStage } from '../../../../../src/data-plane/pipelines/common/stages/compute-usage.ts';
import { createOpenAIAudioTranscriptionsHttpPipeline } from '../../../../../src/data-plane/pipelines/transcription/openai-audio-transcriptions/http.ts';
import { openaiAudioTranscriptionsUsageOptions } from '../../../../../src/data-plane/pipelines/transcription/openai-audio-transcriptions/lib/usage.ts';
import { parseOpenAIAudioTranscriptions } from '../../../../../src/data-plane/pipelines/transcription/openai-audio-transcriptions/stages/parse.ts';
import { MODEL_CATALOG_REVISION } from '../../../../../src/repo/models-cache-contract.ts';
import type { UpstreamRepo } from '../../../../../src/repo/types.ts';
import { buildCustomUpstreamRecord } from '../../../../test-utils/app.ts';
import { createTestGatewayServices, createTestHost, emptyFlagDefaults, httpHead } from '../../common/helpers.ts';
import type { HttpHeaders, HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import { asEntry, optional, required, type Deferred, type ManagedStream, type ProducerScope } from '@floway-dev/pipeline';
import type { OpenAIAudioTranscriptionStreamItem } from '@floway-dev/protocols/openai-audio';
import { assertResponseCanary, createResponseCanary, stubUpstreamModelSnapshot, stubUpstreamSnapshot } from '@floway-dev/test-utils';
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

const seedTranscriptionUpstream = async (upstreams: UpstreamRepo, id: string, modelId: string): Promise<void> => {
  await upstreams.insert({
    upstream: buildCustomUpstreamRecord({ id, sortOrder: 1 }),
    modelsWrite: {
      models: [{
        source: 'manual',
        model: {
          id: modelId,
          upstreamModelId: modelId,
          kind: 'transcription',
          limits: {},
          endpoints: { openaiAudioTranscriptions: {} },
          opaqueBlobCompatibilityScope: { bindToUpstream: true },
          enabledFlags: new Set(),
        },
      }],
      cacheAction: { kind: 'set-fresh', revision: MODEL_CATALOG_REVISION, fetchedAt: Date.now() },
    },
  });
};

const makeTranscriptionPlugin = (
  handler: (
    facts: {
      readonly 'http.headers': HttpHeaders;
      readonly upstream: UpstreamSnapshot;
      readonly model: UpstreamModelSnapshot;
      readonly payload: UpstreamPayload<'openaiAudioTranscriptions'>;
    },
    scope: ProducerScope<UpstreamServices>,
  ) => Promise<{
    readonly http: HttpResponseFact | null;
    readonly outcome: UpstreamOutcome<'openaiAudioTranscriptions'>;
    readonly usageModelKey?: string;
  }>,
): UpstreamPlugin => {
  const space = upstreamFactsFor<'openaiAudioTranscriptions'>();
  const stage = space.defineStage({
    name: 'mock.custom.openaiAudioTranscriptions',
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        payload: required<UpstreamPayload<'openaiAudioTranscriptions'>>(),
      },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiAudioTranscriptions'>>(),
        usageModelKey: optional<string>(),
      },
    },
    async execute(facts, scope) {
      return await handler(facts, scope);
    },
  });

  const pipeline = space.compose('mock.custom.openaiAudioTranscriptions.pipeline', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModelSnapshot>(),
      payload: required<UpstreamPayload<'openaiAudioTranscriptions'>>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiAudioTranscriptions'>>(),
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
    pipelines: { openaiAudioTranscriptions: pipeline },
  };
};

const buildMultipartRequest = async (model: string): Promise<{ headers: HttpHeaders; body: Uint8Array }> => {
  const form = new FormData();
  form.append('model', model);
  form.append('file', new File([new Uint8Array([0x52, 0x49, 0x46, 0x46])], 'clip.wav', { type: 'audio/wav' }));
  const res = new Response(form);
  return {
    headers: [['content-type', res.headers.get('content-type')!]],
    body: new Uint8Array(await res.arrayBuffer()),
  };
};

test('openaiAudioTranscriptions handles token/duration JSON, malformed 200 JSON safely, and non-JSON text/plain', async () => {
  const { repo, services } = createTestGatewayServices();
  await seedTranscriptionUpstream(repo.upstreams, 'up_audio', 'gpt-4o-transcribe');
  const req = await buildMultipartRequest('gpt-4o-transcribe');

  // Malformed JSON on 200 application/json MUST NOT panic; falls back to request-only usage
  const malformedBytes = encoder.encode('{not-valid-json');
  const malformedPlugin = makeTranscriptionPlugin(async () => ({
    http: httpHead(200, [['content-type', 'application/json']]),
    outcome: { kind: 'result', result: malformedBytes },
    usageModelKey: 'transcribe-billed-key',
  }));
  const malformedEntry = asEntry(createOpenAIAudioTranscriptionsHttpPipeline([malformedPlugin]));
  const hMalformed = createTestHost();
  const cMalformed = hMalformed.host.run(malformedEntry, {
    'http.url': 'https://gateway.test/v1/audio/transcriptions',
    'http.method': 'POST',
    'http.headers': req.headers,
    'http.body': req.body,
    'serve.startedAt': Date.now(),
  }, { services });
  const aMalformed = await cMalformed;
  expect(aMalformed.http?.status).toBe(200);
  expect(decoder.decode(aMalformed.http!.body as Uint8Array)).toBe('{not-valid-json');
  const obsMalformed = await hMalformed.host.read(aMalformed.usage!);
  expect(obsMalformed).toEqual({
    kind: 'observed',
    modelKey: 'transcribe-billed-key',
    usage: [{ quantities: {}, pricingFacts: {}, reported: false }],
  });
  hMalformed.host.discard(cMalformed);
  hMalformed.host.close();
  await hMalformed.flushBackground();
  expect(hMalformed.errors).toEqual([]);

  // Token usage with audio split
  const tokenBytes = encoder.encode(JSON.stringify({
    text: 'hello',
    usage: {
      type: 'tokens',
      input_tokens: 100,
      input_token_details: { text_tokens: 20, audio_tokens: 80 },
      output_tokens: 15,
      total_tokens: 115,
    },
  }));
  const tokenPlugin = makeTranscriptionPlugin(async () => ({
    http: httpHead(200, [['content-type', 'application/json']]),
    outcome: { kind: 'result', result: tokenBytes },
  }));
  const tokenEntry = asEntry(createOpenAIAudioTranscriptionsHttpPipeline([tokenPlugin]));
  const hToken = createTestHost();
  const cToken = hToken.host.run(tokenEntry, {
    'http.url': 'https://gateway.test/v1/audio/transcriptions',
    'http.method': 'POST',
    'http.headers': req.headers,
    'http.body': req.body,
    'serve.startedAt': Date.now(),
  }, { services });
  const aToken = await cToken;
  expect(aToken.http?.status).toBe(200);
  const obsToken = await hToken.host.read(aToken.usage!);
  expect(obsToken).toMatchObject({
    kind: 'observed',
    usage: [{ quantities: { input_tokens: '20', input_audio_tokens: '80', output_tokens: '15' } }],
  });
  hToken.host.discard(cToken);
  hToken.host.close();
  await hToken.flushBackground();
  expect(hToken.errors).toEqual([]);

  // Whisper verbose JSON with trailing-zero float `"duration": 4.0`
  const whisperDurationBytes = encoder.encode('{"text":"whisper","duration":4.0}');
  const whisperPlugin = makeTranscriptionPlugin(async () => ({
    http: httpHead(200, [['content-type', 'application/json']]),
    outcome: { kind: 'result', result: whisperDurationBytes },
  }));
  const hWhisper = createTestHost();
  const cWhisper = hWhisper.host.run(asEntry(createOpenAIAudioTranscriptionsHttpPipeline([whisperPlugin])), {
    'http.url': 'https://gateway.test/v1/audio/transcriptions',
    'http.method': 'POST',
    'http.headers': req.headers,
    'http.body': req.body,
    'serve.startedAt': Date.now(),
  }, { services });
  const aWhisper = await cWhisper;
  expect(aWhisper.http?.status).toBe(200);
  const obsWhisper = await hWhisper.host.read(aWhisper.usage!);
  expect(obsWhisper).toMatchObject({
    kind: 'observed',
    usage: [{ quantities: { input_audio_seconds: '4' } }],
  });
  hWhisper.host.discard(cWhisper);
  hWhisper.host.close();
  await hWhisper.flushBackground();
  expect(hWhisper.errors).toEqual([]);

  // OpenAI duration usage JSON with trailing-zero float `"seconds": 10.0`
  const secondsDurationBytes = encoder.encode('{"text":"openai","usage":{"type":"duration","seconds":10.0}}');
  const secondsPlugin = makeTranscriptionPlugin(async () => ({
    http: httpHead(200, [['content-type', 'application/json']]),
    outcome: { kind: 'result', result: secondsDurationBytes },
  }));
  const hSeconds = createTestHost();
  const cSeconds = hSeconds.host.run(asEntry(createOpenAIAudioTranscriptionsHttpPipeline([secondsPlugin])), {
    'http.url': 'https://gateway.test/v1/audio/transcriptions',
    'http.method': 'POST',
    'http.headers': req.headers,
    'http.body': req.body,
    'serve.startedAt': Date.now(),
  }, { services });
  const aSeconds = await cSeconds;
  expect(aSeconds.http?.status).toBe(200);
  const obsSeconds = await hSeconds.host.read(aSeconds.usage!);
  expect(obsSeconds).toMatchObject({
    kind: 'observed',
    usage: [{ quantities: { input_audio_seconds: '10' } }],
  });
  hSeconds.host.discard(cSeconds);
  hSeconds.host.close();
  await hSeconds.flushBackground();
  expect(hSeconds.errors).toEqual([]);

  // Non-JSON text/plain response forwards raw text and records request-only usage
  const plainPlugin = makeTranscriptionPlugin(async () => ({
    http: httpHead(200, [['content-type', 'text/plain; charset=utf-8']]),
    outcome: { kind: 'result', result: encoder.encode('plain transcript text') },
  }));
  const hPlain = createTestHost();
  const cPlain = hPlain.host.run(asEntry(createOpenAIAudioTranscriptionsHttpPipeline([plainPlugin])), {
    'http.url': 'https://gateway.test/v1/audio/transcriptions',
    'http.method': 'POST',
    'http.headers': req.headers,
    'http.body': req.body,
    'serve.startedAt': Date.now(),
  }, { services });
  const aPlain = await cPlain;
  expect(aPlain.http?.status).toBe(200);
  expect(decoder.decode(aPlain.http!.body as Uint8Array)).toBe('plain transcript text');
  const obsPlain = await hPlain.host.read(aPlain.usage!);
  expect(obsPlain).toMatchObject({
    kind: 'observed',
    usage: [{ quantities: {}, pricingFacts: {}, reported: false }],
  });
  hPlain.host.discard(cPlain);
  hPlain.host.close();
  await hPlain.flushBackground();
  expect(hPlain.errors).toEqual([]);
});

test('openaiAudioTranscriptions SSE handles transcript.text.done usage, 204 discard, mid-stream panic, and response canary', async () => {
  const { repo, services } = createTestGatewayServices();
  await seedTranscriptionUpstream(repo.upstreams, 'up_audio', 'gpt-4o-transcribe');
  const req = await buildMultipartRequest('gpt-4o-transcribe');

  // SSE stream with duration usage
  const ssePlugin = makeTranscriptionPlugin(async (_facts, scope) => ({
    http: httpHead(200),
    outcome: {
      kind: 'stream',
      stream: scope.createStream<OpenAIAudioTranscriptionStreamItem, ProtocolStreamError>(async function* () {
        yield { ok: true, value: { eventName: 'transcript.text.delta', data: { type: 'transcript.text.delta', delta: 'hi' } } };
        yield {
          ok: true,
          value: {
            eventName: 'transcript.text.done',
            data: { type: 'transcript.text.done', text: 'hi', usage: { type: 'duration', seconds: 4.5 } },
          },
        };
      }),
    },
  }));
  const sseEntry = asEntry(createOpenAIAudioTranscriptionsHttpPipeline([ssePlugin]));
  const hSse = createTestHost();
  const cSse = hSse.host.run(sseEntry, {
    'http.url': 'https://gateway.test/v1/audio/transcriptions',
    'http.method': 'POST',
    'http.headers': req.headers,
    'http.body': req.body,
    'serve.startedAt': Date.now(),
  }, { services });
  const aSse = await cSse;
  let wire = '';
  for await (const item of hSse.host.read(aSse.http!.body as ManagedStream<Uint8Array, HttpStreamError>)) {
    if (!item.ok) throw item.error.cause;
    wire += decoder.decode(item.value);
  }
  expect(wire).toContain('event: transcript.text.done');
  const obs = await hSse.host.read(aSse.usage!);
  expect(obs).toMatchObject({
    kind: 'observed',
    usage: [{ quantities: { input_audio_seconds: '4.5' } }],
  });
  hSse.host.discard(cSse);
  hSse.host.close();
  await hSse.flushBackground();
  expect(hSse.errors).toEqual([]);

  // Mid-stream panic emits OpenAI internal error SSE frame
  const panicPlugin = makeTranscriptionPlugin(async (_facts, scope) => ({
    http: httpHead(200),
    outcome: {
      kind: 'stream',
      stream: scope.createStream<OpenAIAudioTranscriptionStreamItem, ProtocolStreamError>(async function* () {
        yield { ok: true, value: { eventName: 'transcript.text.delta', data: { type: 'transcript.text.delta', delta: 'hi' } } };
        throw new Error('transcription stream bug');
      }),
    },
  }));
  const panicEntry = asEntry(createOpenAIAudioTranscriptionsHttpPipeline([panicPlugin]));
  const hPanic = createTestHost();
  const cPanic = hPanic.host.run(panicEntry, {
    'http.url': 'https://gateway.test/v1/audio/transcriptions',
    'http.method': 'POST',
    'http.headers': req.headers,
    'http.body': req.body,
    'serve.startedAt': Date.now(),
  }, { services });
  const aPanic = await cPanic;
  let panicWire = '';
  for await (const item of hPanic.host.read(aPanic.http!.body as ManagedStream<Uint8Array, HttpStreamError>)) {
    if (!item.ok) throw item.error.cause;
    panicWire += decoder.decode(item.value);
  }
  expect(panicWire).toContain('transcription stream bug');
  await expect(hPanic.host.read(aPanic.usage!)).rejects.toThrow('transcription stream bug');
  hPanic.host.discard(cPanic);
  hPanic.host.close();
  await hPanic.flushBackground();
  expect(hPanic.errors).toEqual([]);

  // 204 null-body status discards stream before wrapping
  let streamDiscarded = false;
  const noContentPlugin = makeTranscriptionPlugin(async (_facts, scope) => ({
    http: httpHead(204),
    outcome: {
      kind: 'stream',
      stream: scope.createStream<OpenAIAudioTranscriptionStreamItem, ProtocolStreamError>(async function* () {
        try {
          yield { ok: true, value: { eventName: 'transcript.text.delta', data: { type: 'transcript.text.delta', delta: 'never' } } };
        } finally {
          streamDiscarded = true;
        }
      }),
    },
  }));
  const noContentEntry = asEntry(createOpenAIAudioTranscriptionsHttpPipeline([noContentPlugin]));
  const hNoContent = createTestHost();
  const cNoContent = hNoContent.host.run(noContentEntry, {
    'http.url': 'https://gateway.test/v1/audio/transcriptions',
    'http.method': 'POST',
    'http.headers': req.headers,
    'http.body': req.body,
    'serve.startedAt': Date.now(),
  }, { services });
  const aNoContent = await cNoContent;
  expect(aNoContent.http?.status).toBe(204);
  expect(aNoContent.http?.body).toBeNull();
  hNoContent.host.discard(cNoContent);
  hNoContent.host.close();
  await hNoContent.flushBackground();
  expect(hNoContent.errors).toEqual([]);
  expect(streamDiscarded).toBe(true);

  // Malformed non-error SSE object wraps into OpenAI internal error payload instead of emitting verbatim
  const malformedErrPlugin = makeTranscriptionPlugin(async (_facts, scope) => ({
    http: httpHead(200),
    outcome: {
      kind: 'stream',
      stream: scope.createStream<OpenAIAudioTranscriptionStreamItem, ProtocolStreamError>(async function* () {
        yield {
          ok: false,
          error: {
            kind: 'protocol',
            event: { foo: 'bar' },
            cause: new Error('unexpected non-error SSE frame'),
          },
        };
      }),
    },
  }));
  const hMalformedErr = createTestHost();
  const cMalformedErr = hMalformedErr.host.run(asEntry(createOpenAIAudioTranscriptionsHttpPipeline([malformedErrPlugin])), {
    'http.url': 'https://gateway.test/v1/audio/transcriptions',
    'http.method': 'POST',
    'http.headers': req.headers,
    'http.body': req.body,
    'serve.startedAt': Date.now(),
  }, { services });
  const aMalformedErr = await cMalformedErr;
  let malformedErrWire = '';
  for await (const item of hMalformedErr.host.read(aMalformedErr.http!.body as ManagedStream<Uint8Array, HttpStreamError>)) {
    if (!item.ok) throw item.error.cause;
    malformedErrWire += decoder.decode(item.value);
  }
  expect(malformedErrWire).not.toContain('"foo":"bar"');
  expect(malformedErrWire).toContain('"type":"internal_error"');
  expect(malformedErrWire).toContain('unexpected non-error SSE frame');
  await hMalformedErr.host.read(aMalformedErr.usage!);
  hMalformedErr.host.discard(cMalformedErr);
  hMalformedErr.host.close();
  await hMalformedErr.flushBackground();
  expect(hMalformedErr.errors).toEqual([]);

  // Canary on parse + compute-usage
  const canary = createResponseCanary(gatewayFactsFor<'openaiAudioTranscriptions'>());
  const terminal = canary.space.defineStage({
    name: 'test.terminal',
    request: {
      needs: {
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        payload: required<UpstreamPayload<'openaiAudioTranscriptions'>>(),
      },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiAudioTranscriptions'>>(),
      },
    },
    async execute() {
      return { http: httpHead(200, [['content-type', 'text/plain']]), outcome: { kind: 'result', result: encoder.encode('hello') } };
    },
  });

  const usageCanary = canary.space.compose('test.transcriptions.usage.canary', {
    entry: {
      'http.url': required<string>(),
      'http.method': required<string>(),
      'http.headers': required<HttpHeaders>(),
      'http.body': required<Uint8Array | null>(),
      'serve.startedAt': required<number>(),
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModelSnapshot>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: optional<UpstreamOutcome<'openaiAudioTranscriptions'>>(),
      [canary.key]: optional<symbol>(),
    },
    stages: [
      parseOpenAIAudioTranscriptions,
      canary.space.defineStage({
        name: 'discard-usage',
        through: {
          request: { needs: {}, provides: {}, consumes: [] },
          response: { needs: { usage: required<Deferred<UsageObservation>>() }, provides: {}, consumes: ['usage'] },
        },
        async execute(facts, scope) {
          const { usage, ...rest } = await scope.next(facts);
          await scope.read(usage);
          return rest;
        },
      }),
      createComputeUsageStage<'openaiAudioTranscriptions'>(openaiAudioTranscriptionsUsageOptions),
      canary.inject,
    ],
    ending: terminal,
  });
  const hCanary = createTestHost();
  const cCanary = hCanary.host.run(asEntry(usageCanary), {
    'http.url': 'https://gateway.test/v1/audio/transcriptions',
    'http.method': 'POST',
    'http.headers': req.headers,
    'http.body': req.body,
    'serve.startedAt': Date.now(),
    upstream: stubUpstreamSnapshot({ id: 'up_audio', kind: 'custom' }),
    model: stubUpstreamModelSnapshot({ id: 'gpt-4o-transcribe', upstreamModelId: 'gpt-4o-transcribe' }),
  }, { services });
  const rCanary = await cCanary;
  expect(rCanary.http?.status).toBe(200);
  assertResponseCanary(rCanary, canary.token);
  hCanary.host.discard(cCanary);
  hCanary.host.close();
  await hCanary.flushBackground();
  expect(hCanary.errors).toEqual([]);
});
