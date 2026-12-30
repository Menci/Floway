import { afterEach, expect, test, vi } from 'vitest';

import {
  DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS,
  EARLY_STREAM_GRACE_PERIOD_MS,
} from '../../../src/pipelines/common/index.ts';
import {
  buildMockUpstreamRecord,
  FakeTime,
  flushBackground,
  requestApp,
  setupAppTest,
  sseAnthropicMessagesResponse,
  sseOpenAIChatCompletionsResponse,
  sseOpenAIResponsesResponse,
  sseResponse,
  warmModelsForTest,
} from '../../test-utils/app.ts';
import { saveUpstreamForTest } from '@floway-dev/gateway-repo/testing';

afterEach(() => {
  vi.restoreAllMocks();
});

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

// Await `called` before advancing fake timers: reading multipart `File` bodies
// turns the real event loop (Node's `BlobReader` uses internal `setImmediate`),
// so ticking before upstream `fetch` is reached can outrun grace-timer setup.
// https://github.com/nodejs/node/blob/d818f1a89471e73fe9d139b743784b7a9d24224c/lib/internal/blob.js#L574-L579
const mockPendingFetch = () => {
  const upstream = deferred<Response>();
  const called = deferred<AbortSignal | undefined>();
  vi.spyOn(globalThis, 'fetch').mockImplementationOnce((_input, init) => {
    called.resolve(init?.signal ?? undefined);
    return upstream.promise;
  });
  return { upstream, called: called.promise };
};

const setupAllProtocolUpstream = async () => {
  const ctx = await setupAppTest({ clientSettings: {} });
  await ctx.repo.upstreams.deleteAll();
  await saveUpstreamForTest(
    ctx.repo.upstreams,
    buildMockUpstreamRecord({
      id: 'up_all',
      name: 'All Protocols',
      config: {
        baseUrl: 'https://all.example.com/v1',
        apiKey: 'sk-all',
        modelsFetch: { enabled: false },
        endpoints: {
          openaiResponses: {},
          openaiChatCompletions: {},
          anthropicMessages: {},
          geminiGenerateContent: {},
          openaiCompletions: {},
          openaiAudioTranscriptions: {},
        },
      },
    }),
    {
      manualModels: [
        {
          upstreamModelId: 'omni-chat',
          kind: 'generation',
          endpoints: {
            openaiResponses: {},
            openaiChatCompletions: {},
            anthropicMessages: {},
            geminiGenerateContent: {},
            openaiCompletions: {},
          },
        },
        {
          upstreamModelId: 'omni-whisper',
          kind: 'transcription',
          endpoints: {
            openaiAudioTranscriptions: {},
          },
        },
        {
          upstreamModelId: 'omni-speech',
          kind: 'speech',
          endpoints: {
            openaiAudioSpeech: {},
          },
        },
      ],
    },
  );
  await warmModelsForTest();
  return ctx;
};

const decode = (bytes: Uint8Array | undefined): string => new TextDecoder().decode(bytes);

const readAllRemaining = async (reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string> => {
  const parts: string[] = [];
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    parts.push(decode(chunk.value));
  }
  return parts.join('');
};

const audioMultipartBody = (): FormData => {
  const form = new FormData();
  form.set('model', 'omni-whisper');
  form.set('stream', 'true');
  form.set('file', new File([new Uint8Array([1, 2, 3])], 'clip.wav', { type: 'audio/wav' }));
  return form;
};

interface ProtocolCase {
  readonly protocol:
    | 'openaiResponses'
    | 'openaiChatCompletions'
    | 'anthropicMessages'
    | 'geminiGenerateContent'
    | 'openaiCompletions'
    | 'openaiAudioSpeech'
    | 'openaiAudioTranscriptions';
  readonly path: string;
  readonly makeInit: (apiKey: string) => RequestInit;
  readonly expectedKeepalive: string;
  readonly makeUpstreamSuccess: () => Response;
  readonly expectedSuccessSnippet: string;
  readonly expectedErrorSnippet: string;
}

const PROTOCOL_CASES: readonly ProtocolCase[] = [
  {
    protocol: 'openaiResponses',
    path: '/v1/responses',
    makeInit: apiKey => ({
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'omni-chat', input: 'hi', stream: true }),
    }),
    expectedKeepalive: ': keepalive\n\n',
    makeUpstreamSuccess: () => sseOpenAIResponsesResponse({
      id: 'resp_early_1',
      object: 'response',
      status: 'completed',
      model: 'omni-chat',
      output: [{ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'hello responses', annotations: [] }] }],
      usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
    }),
    expectedSuccessSnippet: 'hello responses',
    expectedErrorSnippet: 'event: error',
  },
  {
    protocol: 'openaiChatCompletions',
    path: '/v1/chat/completions',
    makeInit: apiKey => ({
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'omni-chat', messages: [{ role: 'user', content: 'hi' }], stream: true }),
    }),
    expectedKeepalive: ': keepalive\n\n',
    makeUpstreamSuccess: () => sseOpenAIChatCompletionsResponse({
      id: 'chatcmpl_early_1',
      model: 'omni-chat',
      created: 1,
      choices: [{ index: 0, message: { role: 'assistant', content: 'hello chat' }, finish_reason: 'stop' }],
    }),
    expectedSuccessSnippet: 'hello chat',
    expectedErrorSnippet: '"error"',
  },
  {
    protocol: 'anthropicMessages',
    path: '/v1/messages',
    makeInit: apiKey => ({
      method: 'POST',
      headers: { 'x-api-key': apiKey, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'omni-chat', max_tokens: 32, messages: [{ role: 'user', content: 'hi' }], stream: true }),
    }),
    expectedKeepalive: 'event: ping\ndata: {"type":"ping"}\n\n',
    makeUpstreamSuccess: () => sseAnthropicMessagesResponse({
      id: 'msg_early_1',
      model: 'omni-chat',
      content: [{ type: 'text', text: 'hello anthropic' }],
      usage: { input_tokens: 1, output_tokens: 2 },
    }),
    expectedSuccessSnippet: 'hello anthropic',
    expectedErrorSnippet: 'event: error',
  },
  {
    protocol: 'geminiGenerateContent',
    path: '/v1beta/models/omni-chat:streamGenerateContent?alt=sse',
    makeInit: apiKey => ({
      method: 'POST',
      headers: { 'x-goog-api-key': apiKey, 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    }),
    expectedKeepalive: '\n\n',
    makeUpstreamSuccess: () => sseResponse([
      {
        data: {
          candidates: [{ content: { role: 'model', parts: [{ text: 'hello gemini' }] }, finishReason: 'STOP', index: 0 }],
          usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 2, totalTokenCount: 3 },
        },
      },
    ]),
    expectedSuccessSnippet: 'hello gemini',
    expectedErrorSnippet: '\n\n{"error":',
  },
  {
    protocol: 'openaiCompletions',
    path: '/v1/completions',
    makeInit: apiKey => ({
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'omni-chat', prompt: 'hi', stream: true }),
    }),
    expectedKeepalive: ': keepalive\n\n',
    makeUpstreamSuccess: () => sseResponse([
      { data: { id: 'cmpl_early_1', object: 'text_completion', created: 1, model: 'omni-chat', choices: [{ text: 'hello completions', index: 0, finish_reason: 'stop' }] } },
      { data: '[DONE]' },
    ]),
    expectedSuccessSnippet: 'hello completions',
    expectedErrorSnippet: '"error"',
  },
  {
    protocol: 'openaiAudioSpeech',
    path: '/v1/audio/speech',
    makeInit: apiKey => ({
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'omni-speech', input: 'hi', voice: 'alloy', stream_format: 'sse' }),
    }),
    expectedKeepalive: ': keepalive\n\n',
    makeUpstreamSuccess: () => sseResponse([
      { event: 'speech.audio.delta', data: { type: 'speech.audio.delta', audio: 'AAAA' } },
      { event: 'speech.audio.done', data: { type: 'speech.audio.done' } },
    ]),
    expectedSuccessSnippet: 'speech.audio.delta',
    expectedErrorSnippet: '"error"',
  },
  {
    protocol: 'openaiAudioTranscriptions',
    path: '/v1/audio/transcriptions',
    makeInit: apiKey => ({
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}` },
      body: audioMultipartBody(),
    }),
    expectedKeepalive: ': keepalive\n\n',
    makeUpstreamSuccess: () => sseResponse([
      { event: 'transcript.text.delta', data: { type: 'transcript.text.delta', delta: 'hello audio' } },
      { event: 'transcript.text.done', data: { type: 'transcript.text.done', text: 'hello audio' } },
    ]),
    expectedSuccessSnippet: 'hello audio',
    expectedErrorSnippet: '"error"',
  },
];

test('early streaming preserves fast HTTP responses and errors within the grace period', async () => {
  const testCase = PROTOCOL_CASES[0]!;
  const { repo, apiKey } = await setupAllProtocolUpstream();
  await repo.clientSettings.save('key', apiKey.id, {
    earlyStreamResponse: { mode: 'per-protocol', protocols: { [testCase.protocol]: true } },
  });

  vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(testCase.makeUpstreamSuccess());
  const fastOk = await requestApp(testCase.path, testCase.makeInit(apiKey.key));
  expect(fastOk.status).toBe(200);
  expect(fastOk.headers.get('x-accel-buffering')).toBeNull();
  const fastOkText = await fastOk.text();
  expect(fastOkText.startsWith(testCase.expectedKeepalive)).toBe(false);
  expect(fastOkText).toContain(testCase.expectedSuccessSnippet);
  await flushBackground();

  vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
    Response.json(
      { error: { message: 'rate limited', type: 'rate_limit_error' } },
      { status: 429, headers: { 'retry-after': '12' } },
    ),
  );
  const fastFailed = await requestApp(testCase.path, testCase.makeInit(apiKey.key));
  expect(fastFailed.status).toBe(429);
  expect(fastFailed.headers.get('retry-after')).toBe('12');
  await flushBackground();
});

test.each(PROTOCOL_CASES)(
  '$protocol commits SSE with keepalive once slow upstream exceeds grace period and encodes late HTTP errors in-band',
  async testCase => {
    const { repo, apiKey } = await setupAllProtocolUpstream();
    await repo.clientSettings.save('key', apiKey.id, {
      earlyStreamResponse: { mode: 'per-protocol', protocols: { [testCase.protocol]: true } },
    });

    const time = new FakeTime();
    try {
      const { upstream: pendingUpstream, called: upstreamCalled } = mockPendingFetch();

      const responsePromise = requestApp(testCase.path, testCase.makeInit(apiKey.key));
      await upstreamCalled;
      await time.tickAsync(EARLY_STREAM_GRACE_PERIOD_MS);
      const response = await responsePromise;
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('text/event-stream');
      expect(response.headers.get('x-accel-buffering')).toBe('no');

      const reader = response.body!.getReader();
      const prelude = await reader.read();
      expect(decode(prelude.value)).toBe(testCase.expectedKeepalive);

      pendingUpstream.resolve(testCase.makeUpstreamSuccess());
      const rest = await readAllRemaining(reader);
      expect(rest).toContain(testCase.expectedSuccessSnippet);
      await flushBackground();

      const { upstream: pendingFailure, called: failureCalled } = mockPendingFetch();
      const failedPromise = requestApp(testCase.path, testCase.makeInit(apiKey.key));
      await failureCalled;
      await time.tickAsync(EARLY_STREAM_GRACE_PERIOD_MS);
      const failedResponse = await failedPromise;
      expect(failedResponse.status).toBe(200);
      pendingFailure.resolve(
        Response.json({ error: { message: 'rate limited', type: 'rate_limit_error' } }, { status: 429 }),
      );
      const failedText = await failedResponse.text();
      expect(failedText.startsWith(testCase.expectedKeepalive)).toBe(true);
      expect(failedText).toContain(testCase.expectedErrorSnippet);
      await flushBackground();
    } finally {
      time.restore();
    }
  },
);

test('user-scope earlyStreamResponse Off overrides global On and preserves upstream HTTP errors past the grace period', async () => {
  const { repo, apiKey } = await setupAllProtocolUpstream();
  await repo.clientSettings.save('global', 'global', {
    earlyStreamResponse: { mode: 'all', value: true },
  });
  await repo.clientSettings.save('user', String(apiKey.userId), {
    earlyStreamResponse: { mode: 'all', value: false },
  });

  const time = new FakeTime();
  try {
    const { upstream: pendingFailure, called: failureCalled } = mockPendingFetch();
    const responsePromise = requestApp('/v1/responses', {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'omni-chat', input: 'hi', stream: true }),
    });
    await failureCalled;
    await time.tickAsync(EARLY_STREAM_GRACE_PERIOD_MS);
    pendingFailure.resolve(Response.json({ error: { message: 'upstream failed' } }, { status: 429 }));
    const response = await responsePromise;
    expect(response.status).toBe(429);
    await flushBackground();
  } finally {
    time.restore();
  }
});

test('slow transport failure past grace period emits periodic keepalive and protocol-native SSE error, and client cancel aborts upstream', async () => {
  const { repo, apiKey } = await setupAllProtocolUpstream();
  await repo.clientSettings.save('global', 'global', {
    earlyStreamResponse: { mode: 'all', value: true },
  });

  const time = new FakeTime();
  try {
    const { upstream: pendingTransport, called: transportCalled } = mockPendingFetch();
    const errPromise = requestApp('/v1/responses', {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'omni-chat', input: 'hi', stream: true }),
    });
    await transportCalled;
    await time.tickAsync(EARLY_STREAM_GRACE_PERIOD_MS);
    const errRes = await errPromise;
    expect(errRes.status).toBe(200);
    const errReader = errRes.body!.getReader();
    expect(decode((await errReader.read()).value)).toBe(': keepalive\n\n');

    const secondKeepalive = errReader.read();
    await time.tickAsync(DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS);
    expect(decode((await secondKeepalive).value)).toBe(': keepalive\n\n');

    pendingTransport.reject(new TypeError('upstream socket reset'));
    const errorTail = await readAllRemaining(errReader);
    expect(errorTail).toContain('event: error');
    expect(errorTail).toContain('upstream socket reset');
    await flushBackground();

    const { upstream: pendingCancel, called: cancelCalled } = mockPendingFetch();
    const cancelPromise = requestApp('/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'omni-chat', messages: [{ role: 'user', content: 'hi' }], stream: true }),
    });
    const upstreamSignal = await cancelCalled;
    await time.tickAsync(EARLY_STREAM_GRACE_PERIOD_MS);
    const cancelRes = await cancelPromise;
    expect(cancelRes.status).toBe(200);
    const cancelReader = cancelRes.body!.getReader();
    expect(decode((await cancelReader.read()).value)).toBe(': keepalive\n\n');
    expect(upstreamSignal?.aborted).toBe(false);
    await cancelReader.cancel();
    expect(upstreamSignal?.aborted).toBe(true);
    pendingCancel.reject(new DOMException('Aborted', 'AbortError'));
    await flushBackground();
  } finally {
    time.restore();
  }
});

test('openaiResponsesPingKeepAlive switches OpenAI Responses keepalives to event: ping across normal and early streams', async () => {
  const { repo, apiKey } = await setupAllProtocolUpstream();
  const encoder = new TextEncoder();

  const makeStalledResponsesStream = () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
      },
    });
    return {
      response: new Response(body, {
        status: 200,
        headers: { 'content-type': 'text/event-stream; charset=utf-8' },
      }),
      closeWithCompleted: () => {
        const donePayload = JSON.stringify({
          type: 'response.completed',
          sequence_number: 0,
          response: {
            id: 'resp_ping_1',
            object: 'response',
            status: 'completed',
            model: 'omni-chat',
            output: [{ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'done', annotations: [] }] }],
            usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
          },
        });
        controller.enqueue(encoder.encode(`event: response.completed\ndata: ${donePayload}\n\ndata: [DONE]\n\n`));
        controller.close();
      },
    };
  };

  const makeRequest = () => requestApp('/v1/responses', {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'omni-chat', input: 'hi', stream: true }),
  });

  const time = new FakeTime();
  try {
    await repo.clientSettings.save('global', 'global', {
      openaiResponsesPingKeepAlive: true,
    });
    const pingStream = makeStalledResponsesStream();
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(pingStream.response);
    const pingRes = await makeRequest();
    const pingReader = pingRes.body!.getReader();
    const pingTickRead = pingReader.read();
    await time.tickAsync(DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS);
    expect(decode((await pingTickRead).value)).toBe('event: ping\ndata: {"type":"ping"}\n\n');
    pingStream.closeWithCompleted();
    await readAllRemaining(pingReader);
    await flushBackground();

    await repo.clientSettings.save('user', String(apiKey.userId), {
      earlyStreamResponse: { mode: 'per-protocol', protocols: { openaiResponses: true } },
    });
    const { upstream: pendingUpstream, called: upstreamCalled } = mockPendingFetch();
    const earlyPromise = makeRequest();
    await upstreamCalled;
    await time.tickAsync(EARLY_STREAM_GRACE_PERIOD_MS);
    const earlyRes = await earlyPromise;
    expect(earlyRes.status).toBe(200);
    const earlyReader = earlyRes.body!.getReader();
    const earlyPrelude = await earlyReader.read();
    expect(decode(earlyPrelude.value)).toBe('event: ping\ndata: {"type":"ping"}\n\n');
    pendingUpstream.resolve(PROTOCOL_CASES[0]!.makeUpstreamSuccess());
    await readAllRemaining(earlyReader);
    await flushBackground();
  } finally {
    time.restore();
  }
});
