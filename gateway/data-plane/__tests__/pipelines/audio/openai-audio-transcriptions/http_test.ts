import { test, vi } from 'vitest';

import { buildMockUpstreamRecord, flushAsyncWork, requestAppWithWarmModels, setupAppTest } from '../../../test-utils/app.ts';
import type { InMemoryRepo } from '@floway-dev/gateway-repo/testing';
import { saveUpstreamForTest } from '@floway-dev/gateway-repo/testing';
import { getFileStore } from '@floway-dev/platform';
import type { ModelPricing } from '@floway-dev/pricing';
import { withMockedFetch, assertEquals, assertExists } from '@floway-dev/test-utils';

const registerAudioModel = async (
  repo: InMemoryRepo,
  pricing?: ModelPricing,
): Promise<void> => {
  await repo.upstreams.deleteAll();
  await saveUpstreamForTest(repo.upstreams, buildMockUpstreamRecord({
    id: 'up_audio',
    name: 'Audio Provider',
    sortOrder: 1,
    config: {
      baseUrl: 'https://audio.example.com',
      apiKey: 'sk-audio',
      endpoints: {},
      modelsFetch: { enabled: false },
    },
  }), {
    manualModels: [{
      upstreamModelId: 'gpt-4o-transcribe-upstream',
      publicModelId: 'gpt-4o-transcribe',
      kind: 'transcription',
      endpoints: { openaiAudioTranscriptions: {} },
      ...(pricing ? { pricing } : {}),
    }],
  });
};

const transcriptionForm = (fields: readonly [string, string][] = []): FormData => {
  const form = new FormData();
  // File intentionally precedes model: multipart field order is unconstrained.
  form.append('file', new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'audio/wav' }), 'meeting.wav');
  for (const [name, value] of fields) form.append(name, value);
  form.append('model', 'gpt-4o-transcribe');
  return form;
};

test('/v1/audio/transcriptions preserves multipart fields, headers, JSON body, and token usage', async () => {
  const { apiKey, repo } = await setupAppTest();
  await registerAudioModel(repo, {
    entries: [{ rates: { input_tokens: '0.000001', input_audio_tokens: '0.000002', output_tokens: '0.000004' } }],
  });
  let upstreamForm: FormData | undefined;

  await withMockedFetch(
    async request => {
      assertEquals(new URL(request.url).pathname, '/audio/transcriptions');
      upstreamForm = await request.formData();
      return new Response(JSON.stringify({
        text: 'hello world',
        usage: { type: 'tokens', input_tokens: 14, input_token_details: { text_tokens: 4, audio_tokens: 10 }, output_tokens: 45, total_tokens: 59 },
      }), {
        headers: { 'content-type': 'Application/Vnd.OpenAI+JSON; charset=utf-8', 'x-provider-trace': 'trace-a' },
      });
    },
    async () => {
      const response = await requestAppWithWarmModels('/v1/audio/transcriptions', {
        method: 'POST',
        headers: { 'x-api-key': apiKey.key },
        body: transcriptionForm([
          ['language', 'en'],
          ['timestamp_granularities[]', 'word'],
          ['timestamp_granularities[]', 'segment'],
        ]),
      });
      assertEquals(response.status, 200);
      assertEquals(response.headers.get('x-provider-trace'), 'trace-a');
      assertEquals(await response.json(), {
        text: 'hello world',
        usage: { type: 'tokens', input_tokens: 14, input_token_details: { text_tokens: 4, audio_tokens: 10 }, output_tokens: 45, total_tokens: 59 },
      });
    },
  );

  assertExists(upstreamForm);
  assertEquals(upstreamForm.get('model'), 'gpt-4o-transcribe-upstream');
  assertEquals(upstreamForm.get('language'), 'en');
  assertEquals(upstreamForm.getAll('timestamp_granularities[]'), ['word', 'segment']);
  const file = upstreamForm.get('file');
  assertEquals(file instanceof File, true);
  assertEquals((file as File).name, 'meeting.wav');
  assertEquals((file as File).type, 'audio/wav');
  assertEquals(new Uint8Array(await (file as File).arrayBuffer()), new Uint8Array([1, 2, 3, 4]));

  await flushAsyncWork();
  const [usage] = await repo.usage.listAll();
  assertEquals(usage.requests, 1);
  assertEquals(usage.metrics, [
    { metric: 'input_tokens', quantity: '4', unitPrice: '0.000001' },
    { metric: 'input_audio_tokens', quantity: '10', unitPrice: '0.000002' },
    { metric: 'output_tokens', quantity: '45', unitPrice: '0.000004' },
  ]);
});

test('/v1/audio/transcriptions opens SSE with 200 and streams through transcript.text.done', async () => {
  const { apiKey, repo } = await setupAppTest();
  await registerAudioModel(repo, {
    entries: [{ rates: { input_audio_tokens: '0.000001', output_tokens: '0.000001' } }],
  });
  await withMockedFetch(
    () => new Response([
      'data: {"type":"transcript.text.delta","delta":"hel"}',
      '',
      'data: {"type":"transcript.text.done","text":"hello","usage":{"type":"tokens","input_tokens":3,"output_tokens":1,"total_tokens":4}}',
      '',
    ].join('\n'), { status: 201, headers: { 'content-type': 'Text/Event-Stream; charset=utf-8', 'x-stream-trace': 'trace-sse' } }),
    async () => {
      const response = await requestAppWithWarmModels('/v1/audio/transcriptions', {
        method: 'POST', headers: { 'x-api-key': apiKey.key }, body: transcriptionForm([['stream', 'true']]),
      });
      assertEquals(response.status, 200);
      assertEquals(response.headers.get('x-stream-trace'), 'trace-sse');
      const stream = await response.text();
      assertEquals(stream.includes('transcript.text.delta'), true);
      assertEquals(stream.includes('transcript.text.done'), true);
      assertEquals(stream.includes('[DONE]'), false);
    },
  );
  await flushAsyncWork();
  const [usage] = await repo.usage.listAll();
  assertEquals(usage.metrics.map(row => ({ metric: row.metric, quantity: row.quantity })), [
    { metric: 'input_tokens', quantity: '3' },
    { metric: 'output_tokens', quantity: '1' },
  ]);
  const [performance] = await repo.performance.listAll();
  assertEquals(performance.neutral, 1);
  assertEquals(performance.errorsNoOutput, 0);
});

test('/v1/audio/transcriptions completes and cancels an upstream kept open after transcript.text.done', async () => {
  const { apiKey, repo } = await setupAppTest();
  await registerAudioModel(repo);
  let upstreamCancelled = false;
  const encoder = new TextEncoder();
  await withMockedFetch(
    () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"type":"transcript.text.delta","delta":"hel"}\n\n'));
        controller.enqueue(encoder.encode('data: {"type":"transcript.text.done","text":"hello"}\n\n'));
      },
      cancel() {
        upstreamCancelled = true;
      },
    }), { headers: { 'content-type': 'text/event-stream' } }),
    async () => {
      const response = await requestAppWithWarmModels('/v1/audio/transcriptions', {
        method: 'POST', headers: { 'x-api-key': apiKey.key }, body: transcriptionForm([['stream', 'true']]),
      });
      const text = await response.text();
      assertEquals(text.includes('transcript.text.done'), true);
      assertEquals(text.includes('[DONE]'), false);
    },
  );
  assertEquals(upstreamCancelled, true);
});

test.each(['read error', 'premature EOF', 'native error'] as const)('/v1/audio/transcriptions sends a data-only failure after partial output on %s', async mode => {
  const { apiKey, repo } = await setupAppTest();
  await registerAudioModel(repo);
  const partial = 'data: {"type":"transcript.text.delta","delta":"partial"}\n\n';
  let upstream!: ReadableStreamDefaultController<Uint8Array>;
  await withMockedFetch(
    () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        upstream = controller;
        controller.enqueue(new TextEncoder().encode(partial));
      },
    }), { headers: { 'content-type': 'text/event-stream' } }),
    async () => {
      const response = await requestAppWithWarmModels('/v1/audio/transcriptions', {
        method: 'POST', headers: { 'x-api-key': apiKey.key }, body: transcriptionForm([['stream', 'true']]),
      });
      assertEquals(response.status, 200);
      const reader = response.body!.getReader();
      const decode = new TextDecoder();
      assertEquals(decode.decode((await reader.read()).value), partial);
      const message = 'upstream transcription read failed';
      const native = `data: ${JSON.stringify({ error: { code: 'vendor_failure', message } })}\n\n`;
      if (mode === 'read error') upstream.error(new Error(message));
      else if (mode === 'premature EOF') upstream.close();
      else upstream.enqueue(new TextEncoder().encode(native));
      const failure = decode.decode((await reader.read()).value);
      assertEquals(failure.startsWith('data: {"error":'), true);
      if (mode !== 'premature EOF') assertEquals(JSON.parse(failure.slice('data: '.length)).error.message, message);
      if (mode === 'native error') assertEquals(failure, native);
      assertEquals((await reader.read()).done, true);
    },
  );
  await flushAsyncWork();
  const [usage] = await repo.usage.listAll();
  assertEquals(usage.requests, 1);
  const [performance] = await repo.performance.listAll();
  assertEquals(performance.errorsNoOutput, 1);
});

test('/v1/audio/transcriptions counts a bodyless SSE response as a failed request', async () => {
  const { apiKey, repo } = await setupAppTest();
  await registerAudioModel(repo);
  await withMockedFetch(
    () => new Response(null, { headers: { 'content-type': 'text/event-stream', 'x-empty-trace': 'empty-sse' } }),
    async () => {
      const response = await requestAppWithWarmModels('/v1/audio/transcriptions', {
        method: 'POST', headers: { 'x-api-key': apiKey.key }, body: transcriptionForm([['stream', 'true']]),
      });
      assertEquals(response.status, 502);
      assertEquals(response.headers.get('x-empty-trace'), 'empty-sse');
    },
  );
  await flushAsyncWork();
  const [usage] = await repo.usage.listAll();
  assertEquals(usage.requests, 1);
  const [performance] = await repo.performance.listAll();
  assertEquals(performance.errorsNoOutput, 1);
});

test('/v1/audio/transcriptions treats a string-valued SSE error event as an in-band failure', async () => {
  const { apiKey, repo } = await setupAppTest();
  await registerAudioModel(repo);
  await withMockedFetch(
    () => new Response(
      'data: {"error":"rate limited"}\n\n',
      { headers: { 'content-type': 'text/event-stream' } },
    ),
    async () => {
      const response = await requestAppWithWarmModels('/v1/audio/transcriptions', {
        method: 'POST',
        headers: { 'x-api-key': apiKey.key },
        body: transcriptionForm([['stream', 'true']]),
      });
      assertEquals(response.status, 200);
      assertEquals(await response.text(), 'data: {"error":"rate limited"}\n\n');
    },
  );
  await flushAsyncWork();
  const [usage] = await repo.usage.listAll();
  assertEquals(usage.requests, 1);
  const [performance] = await repo.performance.listAll();
  assertEquals(performance.neutral, 0);
  assertEquals(performance.errorsNoOutput, 1);
});

test('/v1/audio/transcriptions preserves text/plain for JSON-looking 2xx bodies and passes invalid UTF-8 2xx bytes losslessly', async () => {
  const { apiKey, repo } = await setupAppTest();
  await registerAudioModel(repo);

  await withMockedFetch(
    () => new Response('{"ok":true}', {
      status: 200,
      headers: { 'content-type': 'text/plain; charset=utf-8', 'x-plain-trace': 'trace-plain' },
    }),
    async () => {
      const response = await requestAppWithWarmModels('/v1/audio/transcriptions', {
        method: 'POST',
        headers: { 'x-api-key': apiKey.key },
        body: transcriptionForm([['response_format', 'text']]),
      });
      assertEquals(response.status, 200);
      assertEquals(response.headers.get('content-type'), 'text/plain; charset=utf-8');
      assertEquals(response.headers.get('x-plain-trace'), 'trace-plain');
      assertEquals(await response.text(), '{"ok":true}');
    },
  );

  const rawBinary = new Uint8Array([0xff, 0xfe, 0x00, 0x80, 0x41, 0xc3, 0x28]);
  await withMockedFetch(
    () => new Response(rawBinary, {
      status: 200,
      headers: { 'content-type': 'application/octet-stream', 'x-bin-trace': 'trace-bin' },
    }),
    async () => {
      const response = await requestAppWithWarmModels('/v1/audio/transcriptions', {
        method: 'POST',
        headers: { 'x-api-key': apiKey.key },
        body: transcriptionForm(),
      });
      assertEquals(response.status, 200);
      assertEquals(response.headers.get('content-type'), 'application/octet-stream');
      assertEquals(response.headers.get('x-bin-trace'), 'trace-bin');
      assertEquals(new Uint8Array(await response.arrayBuffer()), rawBinary);
    },
  );

  await flushAsyncWork();
  const usageRows = await repo.usage.listAll();
  assertEquals(usageRows.length, 1);
  assertEquals(usageRows[0].requests, 2);
  assertEquals(usageRows[0].metrics, []);
});

test('/v1/audio/transcriptions offloads >= 4 MiB chunked multipart audio and streams it directly to upstream without full read-back', async () => {
  const { apiKey, repo } = await setupAppTest();
  await repo.siteSettings.save({ siteName: null, offloadLargeRequestFields: true });
  await registerAudioModel(repo);

  const fileStore = getFileStore();
  const putStreamSpy = vi.spyOn(fileStore, 'putStream');
  const getSpy = vi.spyOn(fileStore, 'get');
  const getStreamSpy = vi.spyOn(fileStore, 'getStream');
  const deleteKeysSpy = vi.spyOn(fileStore, 'deleteKeys');

  const largeAudio = new Uint8Array(4_300_000);
  for (let i = 0; i < largeAudio.byteLength; i += 1) largeAudio[i] = (i * 23 + 9) & 0xff;

  const encoder = new TextEncoder();
  const boundary = 'audio-stream-boundary';
  const parts = [
    encoder.encode(
      `--${boundary}\r\n`
      + 'Content-Disposition: form-data; name="file"; filename="fallback.wav"; filename*=UTF-8\'\'%E5%BD%95%E9%9F%B3.wav\r\n'
      + 'Content-Type: audio/wav\r\n\r\n',
    ),
    largeAudio,
    encoder.encode(
      `\r\n--${boundary}\r\n`
      + 'Content-Disposition: form-data; name="model"\r\n\r\n'
      + 'gpt-4o-transcribe'
      + `\r\n--${boundary}--\r\n`,
    ),
  ];
  const rawBody = new Uint8Array(parts.reduce((sum, p) => sum + p.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    rawBody.set(part, offset);
    offset += part.byteLength;
  }

  let forwardedName: string | undefined;
  let forwardedBytes: Uint8Array | undefined;
  let forwardedContentLength: string | null = null;
  await withMockedFetch(
    async request => {
      forwardedContentLength = request.headers.get('content-length');
      const form = await request.formData();
      assertEquals(form.get('model'), 'gpt-4o-transcribe-upstream');
      const file = form.get('file');
      if (!(file instanceof File)) throw new Error('expected uploaded file');
      forwardedName = file.name;
      forwardedBytes = new Uint8Array(await file.arrayBuffer());
      return new Response(JSON.stringify({ text: 'streamed audio ok' }), {
        headers: { 'content-type': 'application/json' },
      });
    },
    async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const step = 256 * 1024;
          for (let off = 0; off < rawBody.byteLength; off += step) {
            controller.enqueue(rawBody.subarray(off, Math.min(off + step, rawBody.byteLength)));
          }
          controller.close();
        },
      });
      const response = await requestAppWithWarmModels('/v1/audio/transcriptions', {
        method: 'POST',
        headers: {
          'content-type': `multipart/form-data; boundary=${boundary}`,
          'x-api-key': apiKey.key,
        },
        body: stream,
        duplex: 'half',
      } as RequestInit);
      assertEquals(response.status, 200);
      assertEquals(await response.json(), { text: 'streamed audio ok' });
    },
  );

  await flushAsyncWork();
  assertEquals(forwardedName, '录音.wav');
  assertEquals(forwardedBytes, largeAudio);
  assertExists(forwardedContentLength);
  assertEquals(Number(forwardedContentLength) > largeAudio.byteLength, true);
  assertEquals(putStreamSpy.mock.calls.length, 1);
  assertEquals(getSpy.mock.calls.length, 0);
  assertEquals(getStreamSpy.mock.calls.length, 1);
  assertEquals(deleteKeysSpy.mock.calls.length, 1);
});
