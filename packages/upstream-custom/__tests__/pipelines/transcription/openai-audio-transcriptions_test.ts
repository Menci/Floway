import { expect, test, vi } from 'vitest';

import { createFilterIngressHeadersStage } from '../../../src/pipelines/common/stages/filter-ingress-headers.ts';
import { customPipelines } from '../../../src/pipelines/index.ts';
import { openaiAudioTranscriptionsSpace } from '../../../src/pipelines/transcription/openai-audio-transcriptions/lib/facts.ts';
import { openaiAudioTranscriptionsDial } from '../../../src/pipelines/transcription/openai-audio-transcriptions/stages/dial.ts';
import { openaiAudioTranscriptionsHttp } from '../../../src/pipelines/transcription/openai-audio-transcriptions/stages/http.ts';
import { baseModel, baseUpstream, runPipeline, sseBody } from '../../fixtures.ts';
import { HttpTransportError, type HttpHeaders, type HttpResponseFact } from '@floway-dev/http';
import { asEntry, createHostScope, required } from '@floway-dev/pipeline';
import { createResponseCanary, createTestUpstreamServices } from '@floway-dev/test-utils';
import type {
  UpstreamModelSnapshot,
  UpstreamOutcome,
  UpstreamPayload,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

const audioFile = { name: 'voice.wav', mediaType: 'audio/wav', bytes: new Uint8Array([4, 5, 6]) };

const transcriptionPayload = (stream?: string): UpstreamPayload<'openaiAudioTranscriptions'> => ({
  entries: [
    { name: 'model', value: 'public-model' },
    { name: 'file', value: audioFile },
    ...(stream === undefined ? [] : [{ name: 'stream', value: stream }]),
  ],
});

test('selects stream vs result strictly from the requested stream flag rather than sniffing content-type', async () => {
  // Requested stream=true with text/event-stream -> stream outcome.
  const streamingOk = runPipeline(
    customPipelines.openaiAudioTranscriptions,
    {
      'http.headers': [],
      upstream: baseUpstream,
      model: baseModel,
      payload: transcriptionPayload('true'),
    },
    async () => sseBody('event: transcript.text.done\ndata: {"type":"transcript.text.done","text":"hello"}\n\n'),
  );
  const streamAnswer = await streamingOk.call;
  if (streamAnswer.outcome.kind !== 'stream') throw new Error('Expected transcription stream');
  const events = streamingOk.host.read(streamAnswer.outcome.stream);
  await expect(events.next()).resolves.toMatchObject({
    done: false,
    value: { ok: true, value: { eventName: 'transcript.text.done', data: { text: 'hello' } } },
  });
  await expect(events.next()).resolves.toEqual({ done: true, value: undefined });
  streamingOk.host.discard(streamingOk.call);
  streamingOk.host.close();

  // Requested stream=true with JSON response -> 502 error (never falls back to scalar result).
  const streamingMismatch = runPipeline(
    customPipelines.openaiAudioTranscriptions,
    {
      'http.headers': [],
      upstream: baseUpstream,
      model: baseModel,
      payload: transcriptionPayload('true'),
    },
    async () => Response.json({ text: 'hello' }),
  );
  await expect(streamingMismatch.call).resolves.toMatchObject({
    http: { status: 502, statusText: 'Bad Gateway', body: null },
    outcome: {
      kind: 'error',
      source: 'upstream',
      error: { error: { type: 'server_error', message: expect.stringContaining('a stream is required') } },
    },
  });
  streamingMismatch.host.discard(streamingMismatch.call);
  streamingMismatch.host.close();

  // Requested non-stream (no stream entry) with text/event-stream response -> scalar bytes result (never sniffs into stream).
  const sseText = 'event: transcript.text.done\ndata: {"type":"transcript.text.done","text":"hello"}\n\n';
  const nonStreamWithSse = runPipeline(
    customPipelines.openaiAudioTranscriptions,
    {
      'http.headers': [],
      upstream: baseUpstream,
      model: baseModel,
      payload: transcriptionPayload(),
    },
    async () => sseBody(sseText),
  );
  await expect(nonStreamWithSse.call).resolves.toMatchObject({
    http: { status: 200, body: null },
    outcome: { kind: 'result', result: new TextEncoder().encode(sseText) },
  });
  nonStreamWithSse.host.discard(nonStreamWithSse.call);
  nonStreamWithSse.host.close();

  // Requested stream=false with valid JSON and invalid JSON responses.
  const nonStreamJson = runPipeline(
    customPipelines.openaiAudioTranscriptions,
    {
      'http.headers': [],
      upstream: baseUpstream,
      model: baseModel,
      payload: transcriptionPayload('false'),
    },
    async () => Response.json({ text: 'hello' }),
  );
  await expect(nonStreamJson.call).resolves.toMatchObject({
    http: { status: 200, body: null },
    outcome: { kind: 'result', result: new TextEncoder().encode('{"text":"hello"}') },
  });
  nonStreamJson.host.discard(nonStreamJson.call);
  nonStreamJson.host.close();

  const nonStreamBadJson = runPipeline(
    customPipelines.openaiAudioTranscriptions,
    {
      'http.headers': [],
      upstream: baseUpstream,
      model: baseModel,
      payload: transcriptionPayload('false'),
    },
    async () => new Response('{not json', { status: 200, headers: { 'content-type': 'application/json' } }),
  );
  await expect(nonStreamBadJson.call).resolves.toMatchObject({
    http: { status: 502, statusText: 'Bad Gateway', body: null },
    outcome: { kind: 'error', source: 'upstream' },
  });
  nonStreamBadJson.host.discard(nonStreamBadJson.call);
  nonStreamBadJson.host.close();
});

test('cancels the transcription source at the terminal event before delivering native done', async () => {
  const releaseCancel = Promise.withResolvers<void>();
  const encoder = new TextEncoder();
  let upstreamBody!: ReadableStreamDefaultController<Uint8Array>;
  let cancellations = 0;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      upstreamBody = controller;
      controller.enqueue(encoder.encode('data: {"type":"transcript.text.delta","delta":"hel"}\n\n'));
      controller.enqueue(encoder.encode('event: transcript.text.done\ndata: {"type":"transcript.text.done","text":"hello"}\n\n'));
    },
    async cancel() {
      cancellations++;
      await releaseCancel.promise;
    },
  });
  const { host, call } = runPipeline(
    customPipelines.openaiAudioTranscriptions,
    {
      'http.headers': [],
      upstream: baseUpstream,
      model: baseModel,
      payload: transcriptionPayload('true'),
    },
    async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } }),
  );
  const answer = await call;
  if (answer.outcome.kind !== 'stream') throw new Error('Expected transcription stream');
  const events = host.read(answer.outcome.stream);
  await expect(events.next()).resolves.toMatchObject({ done: false, value: { ok: true, value: { data: { delta: 'hel' } } } });
  await expect(events.next()).resolves.toEqual({
    done: false,
    value: { ok: true, value: { eventName: 'transcript.text.done', data: { type: 'transcript.text.done', text: 'hello' } } },
  });
  let settled = false;
  const ending = events.next().then(item => {
    settled = true;
    return item;
  });
  try {
    await vi.waitFor(() => expect(cancellations).toBe(1), { timeout: 500, interval: 5 });
    expect(settled).toBe(false);
  } finally {
    releaseCancel.resolve();
    if (cancellations === 0) upstreamBody.close();
    await expect(ending).resolves.toEqual({ done: true, value: undefined });
    host.discard(call);
    host.close();
  }
});

test.each(['abort', 'transport', 'panic'] as const)('preserves a transcription %s after partial output', async kind => {
  const controller = new AbortController();
  const stop = new Error('client disconnected');
  const failure = kind === 'transport'
    ? new HttpTransportError(new Error('upstream read failed'))
    : new TypeError('upstream body adapter bug');
  let upstreamBody!: ReadableStreamDefaultController<Uint8Array>;
  let abortCause: unknown;
  const body = new ReadableStream<Uint8Array>({
    start(value) {
      upstreamBody = value;
      value.enqueue(new TextEncoder().encode('data: {"type":"transcript.text.delta","delta":"hel"}\n\n'));
    },
  });
  const { host, call, background } = runPipeline(
    customPipelines.openaiAudioTranscriptions,
    {
      'http.headers': [],
      upstream: baseUpstream,
      model: baseModel,
      payload: transcriptionPayload('true'),
    },
    async (_url, { signal }) => {
      if (kind === 'abort') {
        signal!.addEventListener('abort', () => {
          abortCause = signal!.reason;
          upstreamBody.error(abortCause);
        }, { once: true });
      }
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
    },
    controller.signal,
  );
  const answer = await call;
  if (answer.outcome.kind !== 'stream') throw new Error('Expected transcription stream');
  const events = host.read(answer.outcome.stream);
  await expect(events.next()).resolves.toMatchObject({ done: false, value: { ok: true, value: { data: { delta: 'hel' } } } });
  if (kind !== 'abort') upstreamBody.error(failure);
  controller.abort(stop);
  if (kind === 'panic') {
    await expect(events.next()).rejects.toBe(failure);
    host.discard(call);
    host.close();
    await Promise.all(background);
    return;
  }
  const next = await events.next();
  if (next.done || next.value.ok) throw new Error('Expected the original upstream failure');
  expect(next.value.error.kind).toBe(kind);
  expect(next.value.error.cause).toBe(kind === 'abort' ? abortCause : failure);
  await expect(events.next()).resolves.toEqual({ done: true, value: undefined });
  host.discard(call);
  host.close();
  await Promise.all(background);
});

test('retains the terminal transcription frame when raw source cancellation panics', async () => {
  const panic = new TypeError('transcription cancellation bug');
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"type":"transcript.text.done","text":"hello"}\n\n'));
    },
    cancel() {
      throw panic;
    },
  });
  const { host, call } = runPipeline(
    customPipelines.openaiAudioTranscriptions,
    {
      'http.headers': [],
      upstream: baseUpstream,
      model: baseModel,
      payload: transcriptionPayload('true'),
    },
    async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } }),
  );
  const answer = await call;
  if (answer.outcome.kind !== 'stream') throw new Error('Expected transcription stream');
  const events = host.read(answer.outcome.stream);
  await expect(events.next()).resolves.toMatchObject({
    done: false,
    value: { ok: true, value: { data: { type: 'transcript.text.done', text: 'hello' } } },
  });
  await expect(events.next()).rejects.toBe(panic);
  host.discard(call);
  host.close();
});

test('pre-aborted transcription returns local abort error without invoking fetcher', async () => {
  const controller = new AbortController();
  controller.abort(new Error('already cancelled'));
  const fetcher = vi.fn(async () => Response.json({ text: 'never' }));
  const { host, call } = runPipeline(
    customPipelines.openaiAudioTranscriptions,
    {
      'http.headers': [],
      upstream: baseUpstream,
      model: baseModel,
      payload: transcriptionPayload('true'),
    },
    fetcher,
    controller.signal,
  );
  await expect(call).resolves.toEqual({
    http: null,
    outcome: {
      kind: 'error',
      source: 'local',
      error: { error: { type: 'invalid_request_error', message: 'Upstream request cancelled' } },
    },
  });
  expect(fetcher).not.toHaveBeenCalled();
  host.discard(call);
  host.close();
});

test('openaiAudioTranscriptions dial stage preserves response canary on both stream and result paths', async () => {
  const canary = createResponseCanary(openaiAudioTranscriptionsSpace);
  const pipeline = canary.space.compose('test.transcription.canary', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModelSnapshot>(),
      payload: required<UpstreamPayload<'openaiAudioTranscriptions'>>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiAudioTranscriptions'>>(),
    },
    stages: [
      canary.assert,
      createFilterIngressHeadersStage<'openaiAudioTranscriptions'>('bearer'),
      openaiAudioTranscriptionsDial,
      canary.inject,
    ],
    ending: openaiAudioTranscriptionsHttp,
  });

  // Streaming path (uses private `stream` response fact).
  const streamHost = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
  const streamCall = streamHost.run(
    asEntry(pipeline),
    {
      'http.headers': [],
      upstream: baseUpstream,
      model: baseModel,
      payload: transcriptionPayload('true'),
    },
    {
      services: createTestUpstreamServices(async () =>
        sseBody('event: transcript.text.done\ndata: {"type":"transcript.text.done","text":"ok"}\n\n')),
    },
  );
  const streamAnswer = await streamCall;
  if (streamAnswer.outcome.kind !== 'stream') throw new Error('Expected stream');
  for await (const _ of streamHost.read(streamAnswer.outcome.stream)) {
    // consume
  }
  streamHost.discard(streamCall);
  streamHost.close();

  // Result path.
  const resultHost = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
  const resultCall = resultHost.run(
    asEntry(pipeline),
    {
      'http.headers': [],
      upstream: baseUpstream,
      model: baseModel,
      payload: transcriptionPayload(),
    },
    {
      services: createTestUpstreamServices(async () => Response.json({ text: 'ok' })),
    },
  );
  await expect(resultCall).resolves.toMatchObject({
    outcome: { kind: 'result', result: new TextEncoder().encode('{"text":"ok"}') },
  });
  resultHost.discard(resultCall);
  resultHost.close();
});
