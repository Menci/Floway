import { afterEach, expect, test, vi } from 'vitest';

import {
  DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS,
  EARLY_STREAM_GRACE_PERIOD_MS,
} from '../../../../src/data-plane/pipelines/common/index.ts';
import { saveUpstreamForTest } from '../../../repo/upstreams.ts';
import { FakeTime } from '../../../test-time.ts';
import {
  buildCustomUpstreamRecord,
  requestApp,
  setupAppTest,
  sseAnthropicMessagesResponse,
  sseOpenAIChatCompletionsResponse,
  sseOpenAIResponsesResponse,
  sseResponse,
  warmModelsForTest,
} from '../../../test-utils/app.ts';
import { flushBackground } from '../../../test-utils/background-tracker.ts';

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

const setupAllProtocolUpstream = async () => {
  const ctx = await setupAppTest({ clientSettings: {} });
  await ctx.repo.upstreams.deleteAll();
  await saveUpstreamForTest(
    ctx.repo.upstreams,
    buildCustomUpstreamRecord({
      id: 'up_all',
      name: 'All Protocols',
      config: {
        baseUrl: 'https://all.example.com/v1',
        ingressHeadersRules: [],
        apiKey: 'sk-all',
        modelsFetch: { enabled: false, authStyle: 'bearer' },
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
          kind: 'chat',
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
    expectedErrorSnippet: '"error"',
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

test.each(PROTOCOL_CASES)(
  '$protocol preserves fast HTTP responses within grace period and commits SSE with keepalive once slow upstream exceeds grace period',
  async testCase => {
    const { repo, apiKey } = await setupAllProtocolUpstream();
    await repo.clientSettings.save('global', 'global', {
      earlyStreamResponse: { mode: 'per-protocol', protocols: { [testCase.protocol]: true } },
    });

    // 1. Fast success within grace period: returns normal SSE stream without prelude keepalive.
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(testCase.makeUpstreamSuccess());
    const fastOk = await requestApp(testCase.path, testCase.makeInit(apiKey.key));
    expect(fastOk.status).toBe(200);
    expect(fastOk.headers.get('x-accel-buffering')).toBeNull();
    const fastOkText = await fastOk.text();
    expect(fastOkText.startsWith(testCase.expectedKeepalive)).toBe(false);
    expect(fastOkText).toContain(testCase.expectedSuccessSnippet);
    await flushBackground();

    // 2. Fast upstream failure within grace period: preserves verbatim HTTP 429 and Retry-After.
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

    const time = new FakeTime();
    try {
      // 3. Slow success past grace period: commits HTTP 200 SSE + keepalive before upstream resolves.
      const pendingUpstream = deferred<Response>();
      vi.spyOn(globalThis, 'fetch').mockImplementationOnce(() => pendingUpstream.promise);

      const responsePromise = requestApp(testCase.path, testCase.makeInit(apiKey.key));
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

      // 4. Slow failure past grace period: HTTP 200 already committed -> protocol-native in-band SSE error.
      const pendingFailure = deferred<Response>();
      vi.spyOn(globalThis, 'fetch').mockImplementationOnce(() => pendingFailure.promise);
      const failedPromise = requestApp(testCase.path, testCase.makeInit(apiKey.key));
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

test('local validation and unknown-model errors still return real HTTP 4xx when early streaming is enabled', async () => {
  const { repo, apiKey } = await setupAllProtocolUpstream();
  await repo.clientSettings.save('global', 'global', {
    earlyStreamResponse: { mode: 'all', value: true },
  });

  const unknownModel = await requestApp('/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'does-not-exist', messages: [{ role: 'user', content: 'hi' }], stream: true }),
  });
  expect(unknownModel.status).toBe(404);

  const badJson = await requestApp('/v1/responses', {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey.key}`, 'content-type': 'application/json' },
    body: '{bad json',
  });
  expect(badJson.status).toBe(400);

  const missingPrevious = await requestApp('/v1/responses', {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'omni-chat', input: 'hi', previous_response_id: 'resp_missing', stream: true }),
  });
  expect(missingPrevious.status).toBe(400);
});

test('multi-level inheritance (global -> user -> key) controls early streaming and preserves upstream HTTP errors when off', async () => {
  const { repo, apiKey } = await setupAllProtocolUpstream();

  // Global enables per-protocol for openaiResponses; user leaves empty -> key inherits On for openaiResponses, Off for openaiChatCompletions.
  await repo.clientSettings.save('global', 'global', {
    earlyStreamResponse: { mode: 'per-protocol', protocols: { openaiResponses: true } },
  });

  vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
    Response.json({ error: { message: 'upstream failed' } }, { status: 429 }),
  );
  const chatDisabled = await requestApp('/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'omni-chat', messages: [{ role: 'user', content: 'hi' }], stream: true }),
  });
  expect(chatDisabled.status).toBe(429);

  // User overrides uniformly to Off -> key inherits Off even for openaiResponses.
  await repo.clientSettings.save('user', String(apiKey.userId), {
    earlyStreamResponse: { mode: 'all', value: false },
  });
  vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
    Response.json({ error: { message: 'upstream failed' } }, { status: 429 }),
  );
  const responsesOverriddenOff = await requestApp('/v1/responses', {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'omni-chat', input: 'hi', stream: true }),
  });
  expect(responsesOverriddenOff.status).toBe(429);

  // Key overrides openaiResponses back to On -> slow upstream past grace commits early 200 SSE.
  await repo.clientSettings.save('key', apiKey.id, {
    earlyStreamResponse: { mode: 'per-protocol', protocols: { openaiResponses: true } },
  });
  const time = new FakeTime();
  try {
    const pendingFailure = deferred<Response>();
    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(() => pendingFailure.promise);
    const responsesPromise = requestApp('/v1/responses', {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'omni-chat', input: 'hi', stream: true }),
    });
    await time.tickAsync(EARLY_STREAM_GRACE_PERIOD_MS);
    const responsesOverriddenOn = await responsesPromise;
    expect(responsesOverriddenOn.status).toBe(200);
    pendingFailure.resolve(Response.json({ error: { message: 'upstream failed' } }, { status: 429 }));
    expect(await responsesOverriddenOn.text()).toContain('event: error');
    await flushBackground();
  } finally {
    time.restore();
  }
});

test('slow transport failure past grace period emits protocol-native SSE error, Gemini streamGenerateContent works without ?alt=sse, and client cancel aborts upstream', async () => {
  const { repo, apiKey } = await setupAllProtocolUpstream();
  await repo.clientSettings.save('global', 'global', {
    earlyStreamResponse: { mode: 'all', value: true },
  });

  const time = new FakeTime();
  try {
    // 1. Slow transport error past grace period emits in-band SSE error + periodic keep-alive while waiting.
    const pendingTransport = deferred<Response>();
    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(() => pendingTransport.promise);
    const errPromise = requestApp('/v1/responses', {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'omni-chat', input: 'hi', stream: true }),
    });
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

    // 2. Gemini streamGenerateContent without `?alt=sse` shares encode-http's `stream` flag and commits early SSE.
    const pendingGemini = deferred<Response>();
    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(() => pendingGemini.promise);
    const geminiPromise = requestApp('/v1beta/models/omni-chat:streamGenerateContent', {
      method: 'POST',
      headers: { 'x-goog-api-key': apiKey.key, 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    });
    await time.tickAsync(EARLY_STREAM_GRACE_PERIOD_MS);
    const geminiRes = await geminiPromise;
    expect(geminiRes.status).toBe(200);
    expect(geminiRes.headers.get('x-accel-buffering')).toBe('no');
    const geminiReader = geminiRes.body!.getReader();
    expect(decode((await geminiReader.read()).value)).toBe('\n\n');
    pendingGemini.resolve(PROTOCOL_CASES[3]!.makeUpstreamSuccess());
    expect(await readAllRemaining(geminiReader)).toContain('hello gemini');
    await flushBackground();

    // 3. Client disconnecting after early commit cancels the adopted upstream call's AbortSignal.
    let upstreamSignal: AbortSignal | undefined;
    const pendingCancel = deferred<Response>();
    vi.spyOn(globalThis, 'fetch').mockImplementationOnce((_input, init) => {
      upstreamSignal = init?.signal ?? undefined;
      return pendingCancel.promise;
    });
    const cancelPromise = requestApp('/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'omni-chat', messages: [{ role: 'user', content: 'hi' }], stream: true }),
    });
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

  // 1. Default (Off): idle OpenAI Responses stream emits `: keepalive\n\n`.
  const time = new FakeTime();
  try {
    const defaultStream = makeStalledResponsesStream();
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(defaultStream.response);
    const defaultRes = await makeRequest();
    const defaultReader = defaultRes.body!.getReader();
    const defaultTickRead = defaultReader.read();
    await time.tickAsync(DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS);
    expect(decode((await defaultTickRead).value)).toBe(': keepalive\n\n');
    defaultStream.closeWithCompleted();
    await readAllRemaining(defaultReader);
    await flushBackground();

    // 2. Global enables openaiResponsesPingKeepAlive (early streaming still Off): normal idle stream emits event: ping.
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

    // 3. Combined with early streaming past grace period: early prelude also uses event: ping.
    await repo.clientSettings.save('user', String(apiKey.userId), {
      earlyStreamResponse: { mode: 'per-protocol', protocols: { openaiResponses: true } },
    });
    const pendingUpstream = deferred<Response>();
    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(() => pendingUpstream.promise);
    const earlyPromise = makeRequest();
    await time.tickAsync(EARLY_STREAM_GRACE_PERIOD_MS);
    const earlyRes = await earlyPromise;
    expect(earlyRes.status).toBe(200);
    const earlyReader = earlyRes.body!.getReader();
    const earlyPrelude = await earlyReader.read();
    expect(decode(earlyPrelude.value)).toBe('event: ping\ndata: {"type":"ping"}\n\n');
    pendingUpstream.resolve(PROTOCOL_CASES[0]!.makeUpstreamSuccess());
    await readAllRemaining(earlyReader);
    await flushBackground();

    // 4. Key overrides openaiResponsesPingKeepAlive back to Off -> reverts to `: keepalive\n\n`.
    await repo.clientSettings.save('key', apiKey.id, {
      openaiResponsesPingKeepAlive: false,
    });
    const pendingOff = deferred<Response>();
    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(() => pendingOff.promise);
    const keyOffPromise = makeRequest();
    await time.tickAsync(EARLY_STREAM_GRACE_PERIOD_MS);
    const keyOffRes = await keyOffPromise;
    const keyOffReader = keyOffRes.body!.getReader();
    const keyOffPrelude = await keyOffReader.read();
    expect(decode(keyOffPrelude.value)).toBe(': keepalive\n\n');
    pendingOff.resolve(PROTOCOL_CASES[0]!.makeUpstreamSuccess());
    await readAllRemaining(keyOffReader);
    await flushBackground();
  } finally {
    time.restore();
  }
});
