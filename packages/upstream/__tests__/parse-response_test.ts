import { expect, it } from 'vitest';

import { protocolErrorDebugFields, type InternalDebugError } from '../src/error.ts';
import { httpTerminal } from '../src/http-terminal.ts';
import {
  httpDialError,
  parseJsonBody,
  parseJsonBodyWithRawNumbers,
  parseUpstreamResult,
  parseUpstreamStream,
  type ProtocolStreamDecoder,
} from '../src/parse-response.ts';
import {
  upstreamFactsFor,
  type UpstreamEntryFacts,
  type UpstreamModelSnapshot,
  type UpstreamOperation,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamPipeline,
  type UpstreamServices,
  type UpstreamSnapshot,
} from '../src/pipeline-facts.ts';
import { HttpTransportError, type Fetcher, type HttpHeaders, type HttpResponseFact, type HttpStreamError } from '@floway-dev/http';
import { asEntry, createHostScope, optional, required } from '@floway-dev/pipeline';
import { isJsonObject, isRawNumber } from '@floway-dev/protocols/common';
import { decodeOpenAIChatCompletionsStream } from '@floway-dev/protocols/openai-chat-completions';
import { stubUpstreamModelSnapshot, stubUpstreamSnapshot } from '@floway-dev/test-utils';

interface TestServices extends UpstreamServices {
  observeParserPanic(panic: unknown): void;
}

const formatError = (status: number | null, message: string, diagnostic?: InternalDebugError) => ({
  error: { status, message, ...protocolErrorDebugFields(diagnostic) },
});

const TEST_CHUNK_BYTES = 1024 * 1024;
const TEST_RESULT_BODY_LIMIT = 2 * TEST_CHUNK_BYTES;
const TEST_ERROR_BODY_LIMIT = TEST_CHUNK_BYTES;

const recordParserPanic = <T>(promise: Promise<T>, services: TestServices): Promise<T> => promise.catch((panic: unknown) => {
  services.observeParserPanic(panic);
  throw panic;
});

const embeddingsSpace = upstreamFactsFor<'openaiEmbeddings'>().extend<object, object, TestServices>();
const chatSpace = upstreamFactsFor<'openaiChatCompletions'>().extend<object, object, TestServices>();

const embeddingsDial = embeddingsSpace.defineStage({
  name: 'test.openaiEmbeddings.dial',
  through: {
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        payload: required<UpstreamPayload<'openaiEmbeddings'>>(),
      },
      provides: {
        'http.url': required<string>(),
        'http.method': required<string>(),
        'http.body': required<Uint8Array | null>(),
      },
      consumes: [],
    },
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
        'http.error': optional<HttpStreamError>(),
      },
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
      },
      consumes: ['http.error'],
    },
  },
  async execute(facts, scope) {
    const { 'http.error': failure, ...answer } = await scope.next({
      ...facts,
      'http.url': 'https://service.test/v1/embeddings',
      'http.method': 'POST',
      'http.body': new TextEncoder().encode(JSON.stringify(facts.payload)),
    });
    if (failure !== undefined) return { ...answer, outcome: httpDialError(failure, formatError) };
    if (answer.http === null) throw new Error('Expected HTTP response headers or a dial error');
    const parsing = parseUpstreamResult(answer.http, scope, bytes => {
      const result = parseJsonBody(bytes);
      if (!result.ok) return result;
      return isJsonObject(result.value)
        ? { ok: true, value: result.value }
        : { ok: false, error: new Error('Expected a JSON object') };
    }, formatError, { maxResultBodyBytes: TEST_RESULT_BODY_LIMIT, maxErrorBodyBytes: TEST_ERROR_BODY_LIMIT });
    const parsed = await recordParserPanic(parsing, scope.services);
    return { ...answer, http: parsed.http, outcome: parsed.outcome };
  },
});

const embeddingsPipeline = embeddingsSpace.compose('test.openaiEmbeddings', {
  entry: {
    'http.headers': required<HttpHeaders>(),
    upstream: required<UpstreamSnapshot>(),
    model: required<UpstreamModelSnapshot>(),
    payload: required<UpstreamPayload<'openaiEmbeddings'>>(),
  },
  exit: {
    http: required<HttpResponseFact | null>(),
    outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
  },
  stages: [embeddingsDial],
  ending: httpTerminal,
});

const makeChatPipeline = (
  decode: ProtocolStreamDecoder<unknown> = decodeOpenAIChatCompletionsStream,
) => {
  const dial = chatSpace.defineStage({
    name: 'test.openaiChatCompletions.dial',
    through: {
      request: {
        needs: {
          'http.headers': required<HttpHeaders>(),
          upstream: required<UpstreamSnapshot>(),
          model: required<UpstreamModelSnapshot>(),
          payload: required<UpstreamPayload<'openaiChatCompletions'>>(),
        },
        provides: {
          'http.url': required<string>(),
          'http.method': required<string>(),
          'http.body': required<Uint8Array | null>(),
        },
        consumes: [],
      },
      response: {
        needs: {
          http: required<HttpResponseFact | null>(),
          'http.error': optional<HttpStreamError>(),
        },
        provides: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
        },
        consumes: ['http.error'],
      },
    },
    async execute(facts, scope) {
      const { 'http.error': failure, ...answer } = await scope.next({
        ...facts,
        'http.url': 'https://service.test/v1/chat/completions',
        'http.method': 'POST',
        'http.body': new TextEncoder().encode(JSON.stringify(facts.payload)),
      });
      if (failure !== undefined) return { ...answer, outcome: httpDialError(failure, formatError) };
      if (answer.http === null) throw new Error('Expected HTTP response headers or a dial error');
      const parsing = parseUpstreamStream(
        answer.http,
        scope,
        decode as typeof decodeOpenAIChatCompletionsStream,
        formatError,
        TEST_ERROR_BODY_LIMIT,
      );
      const parsed = await recordParserPanic(parsing, scope.services);
      return { ...answer, http: parsed.http, outcome: parsed.outcome };
    },
  });

  return chatSpace.compose('test.openaiChatCompletions', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModelSnapshot>(),
      payload: required<UpstreamPayload<'openaiChatCompletions'>>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
    },
    stages: [dial],
    ending: httpTerminal,
  });
};

const chatPipeline = makeChatPipeline();

const embeddingsRequest: UpstreamEntryFacts<'openaiEmbeddings'> = {
  'http.headers': [],
  upstream: stubUpstreamSnapshot(),
  model: stubUpstreamModelSnapshot(),
  payload: { model: 'test-model', input: 'hello' },
};

const chatRequest: UpstreamEntryFacts<'openaiChatCompletions'> = {
  'http.headers': [],
  upstream: stubUpstreamSnapshot(),
  model: stubUpstreamModelSnapshot(),
  payload: { model: 'test-model', messages: [] },
};

const runWith = <Op extends UpstreamOperation>(
  pipeline: UpstreamPipeline<Op, TestServices>,
  facts: UpstreamEntryFacts<Op>,
  fetcher: Fetcher,
  signal = new AbortController().signal,
) => {
  const background: Promise<unknown>[] = [];
  const parserPanics: unknown[] = [];
  const host = createHostScope({ signal, waitUntil: work => { background.push(work); } });
  const call = host.run(asEntry(pipeline), facts, {
    services: {
      fetcher: () => Promise.resolve(fetcher),
      observeParserPanic: panic => { parserPanics.push(panic); },
    },
  });
  return { host, call, background, parserPanics };
};

const eventStreamResponse = (body: BodyInit) =>
  new Response(body, { headers: { 'content-type': 'text/event-stream' } });

it('distinguishes standard JSON parsing from raw-number JSON parsing', () => {
  const bytes = new TextEncoder().encode('{"code":500.0,"big":9007199254740993}');
  const standard = parseJsonBody(bytes);
  expect(standard.ok).toBe(true);
  if (!standard.ok) throw new Error('Expected ok standard JSON');
  const standardObj = standard.value as { code: unknown; big: unknown };
  expect(typeof standardObj.code).toBe('number');
  expect(standardObj.code).toBe(500);
  expect(isRawNumber(standardObj.code)).toBe(false);

  const raw = parseJsonBodyWithRawNumbers(bytes);
  expect(raw.ok).toBe(true);
  if (!raw.ok) throw new Error('Expected ok raw-number JSON');
  const rawObj = raw.value as { code: unknown; big: unknown };
  expect(isRawNumber(rawObj.code)).toBe(true);
  expect(isRawNumber(rawObj.big)).toBe(true);
  expect(JSON.stringify(raw.value)).toBe('{"code":500.0,"big":9007199254740993}');
});

it('formats pre-header transport and cancellation errors through httpDialError', async () => {
  const nested = new Error('socket closed');
  const cause = new TypeError('dial failed', { cause: nested });
  const failure = new HttpTransportError(cause);
  const outage = runWith(embeddingsPipeline, embeddingsRequest, async () => { throw failure; });
  await expect(outage.call).resolves.toEqual({
    http: null,
    outcome: {
      kind: 'error',
      source: 'upstream',
      error: {
        error: {
          status: null,
          message: 'dial failed',
          provider_specific_fields: {
            name: 'HttpTransportError',
            stack: failure.stack,
            cause: {
              name: 'TypeError',
              message: 'dial failed',
              stack: cause.stack,
              cause: { name: 'Error', message: 'socket closed', stack: nested.stack },
            },
          },
        },
      },
    },
  });
  outage.host.discard(outage.call);
  outage.host.close();

  const controller = new AbortController();
  controller.abort(new Error('stopped'));
  const cancelled = runWith(embeddingsPipeline, embeddingsRequest, async () => { throw new Error('unexpected'); }, controller.signal);
  await expect(cancelled.call).resolves.toEqual({
    http: null,
    outcome: { kind: 'error', source: 'local', error: { error: { status: 499, message: 'Upstream request cancelled' } } },
  });
  cancelled.host.discard(cancelled.call);
  cancelled.host.close();
});

it('parses non-2xx JSON errors with standard JS numbers and wraps plain text errors', async () => {
  const headerLines = [['x-upstream', 'a'], ['x-upstream', 'b']] as const;
  const json = runWith(embeddingsPipeline, embeddingsRequest, async () => Object.assign(new Response('{"error":{"code":500.0,"message":"boom"}}', {
    status: 500,
    statusText: 'Internal Server Error',
  }), { headerLines }));
  const answer = await json.call;
  expect(answer.http).toEqual({
    status: 500,
    statusText: 'Internal Server Error',
    headers: headerLines,
    body: null,
    startedAt: expect.any(Number),
  });
  expect(answer.outcome.kind).toBe('error');
  if (answer.outcome.kind !== 'error') throw new Error('Expected error outcome');
  const body = answer.outcome.error as { error: { code: unknown; message: string } };
  expect(typeof body.error.code).toBe('number');
  expect(body.error.code).toBe(500);
  expect(isRawNumber(body.error.code)).toBe(false);
  json.host.discard(json.call);
  json.host.close();

  const plain = runWith(embeddingsPipeline, embeddingsRequest, async () => new Response('provider rejected input', { status: 400 }));
  await expect(plain.call).resolves.toMatchObject({
    http: { status: 400, body: null },
    outcome: { kind: 'error', source: 'upstream', error: { error: { status: 400, message: 'provider rejected input' } } },
  });
  plain.host.discard(plain.call);
  plain.host.close();
});

it('preserves status on non-2xx transport failure and returns http: null on non-2xx abort', async () => {
  const cause = new Error('peer reset');
  const failure = new HttpTransportError(cause);
  const brokenBody = new ReadableStream<Uint8Array>({ start: controller => { controller.error(failure); } });
  const headerLines = [['retry-after', '30']] as const;
  const transportRun = runWith(embeddingsPipeline, embeddingsRequest, async () => Object.assign(new Response(brokenBody, {
    status: 503,
    statusText: 'Unavailable',
  }), { headerLines }));
  await expect(transportRun.call).resolves.toEqual({
    http: { status: 503, statusText: 'Unavailable', headers: headerLines, body: null, startedAt: expect.any(Number) },
    outcome: {
      kind: 'error',
      source: 'upstream',
      error: {
        error: {
          status: 503,
          message: 'peer reset',
          provider_specific_fields: {
            name: 'HttpTransportError',
            stack: failure.stack,
            cause: { name: 'Error', message: 'peer reset', stack: cause.stack },
          },
        },
      },
    },
  });
  transportRun.host.discard(transportRun.call);
  transportRun.host.close();
  await Promise.all(transportRun.background);

  const abortController = new AbortController();
  const abortReason = new Error('cancelled while reading 401');
  const abortRun = runWith(embeddingsPipeline, embeddingsRequest, async (_url, init) => {
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        init.signal?.addEventListener('abort', () => {
          controller.error(init.signal?.reason);
        }, { once: true });
        abortController.abort(abortReason);
      },
    });
    return new Response(body, { status: 401, statusText: 'Unauthorized' });
  }, abortController.signal);
  await expect(abortRun.call).resolves.toEqual({
    http: null,
    outcome: { kind: 'error', source: 'local', error: { error: { status: 499, message: 'Upstream request cancelled' } } },
  });
  abortRun.host.discard(abortRun.call);
  abortRun.host.close();
  await Promise.all(abortRun.background);
});

it('maps damaged 2xx scalar bodies, 204 empty bodies, and 2xx transport failures to 502 Bad Gateway, and 2xx aborts to http: null', async () => {
  const damaged = runWith(embeddingsPipeline, embeddingsRequest, async () => new Response('null', {
    status: 200,
    statusText: 'OK',
    headers: { 'content-type': 'application/json', 'x-request-id': 'req-1' },
  }));
  await expect(damaged.call).resolves.toMatchObject({
    http: {
      status: 502,
      statusText: 'Bad Gateway',
      headers: [['content-type', 'application/json'], ['x-request-id', 'req-1']],
      body: null,
    },
    outcome: { kind: 'error', source: 'upstream', error: { error: { status: 502, message: 'Expected a JSON object' } } },
  });
  damaged.host.discard(damaged.call);
  damaged.host.close();

  const empty204 = runWith(embeddingsPipeline, embeddingsRequest, async () => new Response(null, { status: 204, statusText: 'No Content' }));
  await expect(empty204.call).resolves.toMatchObject({
    http: { status: 502, statusText: 'Bad Gateway', body: null },
    outcome: { kind: 'error', source: 'upstream', error: { error: { status: 502 } } },
  });
  empty204.host.discard(empty204.call);
  empty204.host.close();

  const transportErr = new HttpTransportError(new Error('truncated 200 body'));
  const broken200 = new ReadableStream<Uint8Array>({ start: controller => { controller.error(transportErr); } });
  const ioFail = runWith(embeddingsPipeline, embeddingsRequest, async () => new Response(broken200, { status: 200, statusText: 'OK' }));
  await expect(ioFail.call).resolves.toMatchObject({
    http: { status: 502, statusText: 'Bad Gateway', body: null },
    outcome: { kind: 'error', source: 'upstream', error: { error: { status: 502, message: 'truncated 200 body' } } },
  });
  ioFail.host.discard(ioFail.call);
  ioFail.host.close();
  await Promise.all(ioFail.background);

  const abortController = new AbortController();
  const abortRun = runWith(embeddingsPipeline, embeddingsRequest, async (_url, init) => {
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        init.signal?.addEventListener('abort', () => { controller.error(init.signal?.reason); }, { once: true });
        abortController.abort(new Error('stopped mid-body'));
      },
    });
    return new Response(body, { status: 200, statusText: 'OK' });
  }, abortController.signal);
  await expect(abortRun.call).resolves.toEqual({
    http: null,
    outcome: { kind: 'error', source: 'local', error: { error: { status: 499, message: 'Upstream request cancelled' } } },
  });
  abortRun.host.discard(abortRun.call);
  abortRun.host.close();
  await Promise.all(abortRun.background);
});

it.each([
  { path: 'a successful scalar', status: 200, streaming: false, limit: TEST_RESULT_BODY_LIMIT },
  { path: 'an HTTP error for a scalar', status: 429, streaming: false, limit: TEST_ERROR_BODY_LIMIT },
  { path: 'an HTTP error for a stream', status: 429, streaming: true, limit: TEST_ERROR_BODY_LIMIT },
])('panics with RangeError on byte overflow while draining remaining $path body', async ({ status, streaming, limit }) => {
  const chunk = new Uint8Array(TEST_CHUNK_BYTES);
  const overflowAt = limit + chunk.byteLength;
  const totalBytes = 64 * chunk.byteLength;
  const waitingForCleanup = Promise.withResolvers<void>();
  const releaseCleanup = Promise.withResolvers<void>();
  let emittedBytes = 0;
  let foregroundBytes = 0;
  let done = false;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (emittedBytes === overflowAt) {
        waitingForCleanup.resolve();
        await releaseCleanup.promise;
      }
      if (emittedBytes === totalBytes) {
        done = true;
        controller.close();
        return;
      }
      if (background.length === 0) foregroundBytes += chunk.byteLength;
      emittedBytes += chunk.byteLength;
      controller.enqueue(chunk);
    },
  }, { highWaterMark: 0 });

  const fetcher: Fetcher = async () => new Response(body, { status });
  const { host, call, background, parserPanics } = streaming
    ? runWith(chatPipeline, chatRequest, fetcher)
    : runWith(embeddingsPipeline, embeddingsRequest, fetcher);
  const settled = call.catch((panic: unknown) => panic);
  try {
    await waitingForCleanup.promise;
    expect(background).toHaveLength(1);
    const panic = await settled;
    expect(panic).toBeInstanceOf(RangeError);
    expect(panic).toHaveProperty('message', `Upstream response body exceeds ${limit} bytes`);
    expect(parserPanics).toHaveLength(1);
    expect(panic).toBe(parserPanics[0]);
    expect(foregroundBytes).toBe(overflowAt);
    expect(emittedBytes).toBe(overflowAt);
    expect(done).toBe(false);
  } finally {
    releaseCleanup.resolve();
    host.close();
    await Promise.all(background);
  }
  expect(emittedBytes).toBe(totalBytes);
  expect(done).toBe(true);
});

it('maps non-SSE 2xx, 204, and snippet failures on streaming endpoints and preserves UTF-8 multi-byte boundaries', async () => {
  // 204 No Content on streaming endpoint -> 502 with <empty>.
  const empty204 = runWith(chatPipeline, chatRequest, async () => new Response(null, { status: 204, statusText: 'No Content' }));
  await expect(empty204.call).resolves.toMatchObject({
    http: { status: 502, statusText: 'Bad Gateway', body: null },
    outcome: {
      kind: 'error',
      source: 'upstream',
      error: {
        error: {
          status: 502,
          message: 'Upstream returned 204 with content-type "unknown" but a stream is required. Body: <empty>',
        },
      },
    },
  });
  empty204.host.discard(empty204.call);
  empty204.host.close();

  // Multi-byte UTF-8 split across chunks AND exceeding 1024 chars without U+FFFD replacement chars.
  const encoder = new TextEncoder();
  const cjkBytes = encoder.encode('中'.repeat(1100)); // 3300 bytes, 1100 chars
  // Cut in the middle of a 3-byte character for chunk 1 and chunk 2, then keep a third chunk to prove discard.
  const splitPoint = 16; // not a multiple of 3!
  let tailPulled = false;
  const utf8Stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(cjkBytes.subarray(0, splitPoint));
      controller.enqueue(cjkBytes.subarray(splitPoint, 3076)); // ends mid-codepoint past 1024 chars!
    },
    pull(controller) {
      tailPulled = true;
      controller.enqueue(cjkBytes.subarray(3076));
      controller.close();
    },
  });
  const nonSse = runWith(chatPipeline, chatRequest, async () => new Response(utf8Stream, {
    status: 200,
    statusText: 'OK',
    headers: { 'content-type': 'application/json' },
  }));
  const nonSseAnswer = await nonSse.call;
  expect(nonSseAnswer.http).toMatchObject({ status: 502, statusText: 'Bad Gateway', body: null });
  expect(nonSseAnswer.outcome.kind).toBe('error');
  if (nonSseAnswer.outcome.kind !== 'error') throw new Error('Expected error outcome');
  const message = (nonSseAnswer.outcome.error as { error: { message: string } }).error.message;
  expect(message).toContain('Upstream returned 200 with content-type "application/json"');
  expect(message).toContain(`${'中'.repeat(1024)}...[truncated]`);
  expect(message).not.toContain('\uFFFD');
  nonSse.host.discard(nonSse.call);
  nonSse.host.close();
  await Promise.all(nonSse.background);
  expect(tailPulled).toBe(true);

  // 4-byte UTF-8 surrogate pair straddling UTF-16 index 1023/1024 must not produce a lone surrogate or U+FFFD on wire encode.
  const emojiBytes = encoder.encode(`a${'😀'.repeat(600)}`);
  const emojiRun = runWith(chatPipeline, chatRequest, async () => new Response(emojiBytes, {
    status: 200,
    headers: { 'content-type': 'text/plain' },
  }));
  const emojiAnswer = await emojiRun.call;
  expect(emojiAnswer.http).toMatchObject({ status: 502, statusText: 'Bad Gateway', body: null });
  if (emojiAnswer.outcome.kind !== 'error') throw new Error('Expected error outcome');
  const emojiMessage = (emojiAnswer.outcome.error as { error: { message: string } }).error.message;
  expect(emojiMessage).toContain(`a${'😀'.repeat(511)}...[truncated]`);
  expect(new TextDecoder().decode(encoder.encode(emojiMessage))).toBe(emojiMessage);
  expect(new TextDecoder().decode(encoder.encode(emojiMessage))).not.toContain('\uFFFD');
  emojiRun.host.discard(emojiRun.call);
  emojiRun.host.close();

  // Large single streaming chunk is sliced to bounded bytes before UTF-8 decoding.
  const hugeChunk = new Uint8Array(64 * 1024).fill(0x78); // 'x'
  const hugeRun = runWith(chatPipeline, chatRequest, async () => new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(hugeChunk);
        controller.close();
      },
    }),
    { status: 200, headers: { 'content-type': 'text/plain' } },
  ));
  const hugeAnswer = await hugeRun.call;
  if (hugeAnswer.outcome.kind !== 'error') throw new Error('Expected error outcome');
  expect((hugeAnswer.outcome.error as { error: { message: string } }).error.message).toContain(`${'x'.repeat(1024)}...[truncated]`);
  hugeRun.host.discard(hugeRun.call);
  hugeRun.host.close();
  await Promise.all(hugeRun.background);

  // Transport error while reading non-SSE 200 snippet -> 502 Bad Gateway.
  const snippetErr = new HttpTransportError(new Error('snippet read reset'));
  const snippetTransport = runWith(chatPipeline, chatRequest, async () => new Response(
    new ReadableStream<Uint8Array>({ start: c => { c.error(snippetErr); } }),
    { status: 200, headers: { 'content-type': 'text/plain' } },
  ));
  await expect(snippetTransport.call).resolves.toMatchObject({
    http: { status: 502, statusText: 'Bad Gateway', body: null },
    outcome: { kind: 'error', source: 'upstream', error: { error: { status: 502, message: 'snippet read reset' } } },
  });
  snippetTransport.host.discard(snippetTransport.call);
  snippetTransport.host.close();
  await Promise.all(snippetTransport.background);

  // Abort while reading non-SSE 200 snippet -> http: null + 499.
  const abortController = new AbortController();
  const snippetAbort = runWith(chatPipeline, chatRequest, async (_url, init) => new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        init.signal?.addEventListener('abort', () => { controller.error(init.signal?.reason); }, { once: true });
        abortController.abort(new Error('snippet aborted'));
      },
    }),
    { status: 200, headers: { 'content-type': 'text/plain' } },
  ), abortController.signal);
  await expect(snippetAbort.call).resolves.toEqual({
    http: null,
    outcome: { kind: 'error', source: 'local', error: { error: { status: 499, message: 'Upstream request cancelled' } } },
  });
  snippetAbort.host.discard(snippetAbort.call);
  snippetAbort.host.close();
  await Promise.all(snippetAbort.background);
});

it('yields ProtocolDecodeError before discarding remaining source and auto-drains on source Err without premature discard', async () => {
  // 1. ProtocolDecodeError on Ok frame: yield FIRST, discard ONLY after yield resumes.
  let openController!: ReadableStreamDefaultController<Uint8Array>;
  const openBody = new ReadableStream<Uint8Array>({
    start(controller) {
      openController = controller;
      controller.enqueue(new TextEncoder().encode('data: {broken}\n\n'));
    },
  });
  const decodeErrRun = runWith(chatPipeline, chatRequest, async () => eventStreamResponse(openBody));
  const decodeErrAnswer = await decodeErrRun.call;
  expect(decodeErrAnswer.http).toMatchObject({ status: 200, body: null });
  if (decodeErrAnswer.outcome.kind !== 'stream') throw new Error('Expected a stream outcome');
  const decodeCursor = decodeErrRun.host.read(decodeErrAnswer.outcome.stream);
  const first = await decodeCursor.next();
  expect(first).toMatchObject({ done: false, value: { ok: false, error: { kind: 'protocol' } } });
  // Discard must NOT have happened before the Err frame was yielded!
  expect(decodeErrRun.background).toHaveLength(0);
  // Pulling done resumes parseStream after yield, triggering cursor.discard().
  expect(await decodeCursor.next()).toEqual({ done: true, value: undefined });
  expect(decodeErrRun.background).toHaveLength(1);
  openController.close();
  decodeErrRun.host.discard(decodeErrRun.call);
  decodeErrRun.host.close();
  await Promise.all(decodeErrRun.background);

  // 2. Source Err (HttpStreamError): yield FIRST, no manual discard before yield; runtime auto-drains on exit.
  const cause = new HttpTransportError(new Error('read failed'));
  const failingBody = new ReadableStream<Uint8Array>({ start: controller => { controller.error(cause); } });
  const sourceErrRun = runWith(chatPipeline, chatRequest, async () => eventStreamResponse(failingBody));
  const sourceErrAnswer = await sourceErrRun.call;
  if (sourceErrAnswer.outcome.kind !== 'stream') throw new Error('Expected a stream outcome');
  const sourceCursor = sourceErrRun.host.read(sourceErrAnswer.outcome.stream);
  const failed = await sourceCursor.next();
  expect(failed).toMatchObject({ done: false, value: { ok: false, error: { kind: 'transport' } } });
  if (failed.done || failed.value.ok) throw new Error('Expected transport error');
  expect(failed.value.error.cause).toBe(cause);
  expect(sourceErrRun.background).toHaveLength(0);
  expect(await sourceCursor.next()).toEqual({ done: true, value: undefined });
  expect(sourceErrRun.background).toHaveLength(1);
  sourceErrRun.host.discard(sourceErrRun.call);
  sourceErrRun.host.close();
  await Promise.all(sourceErrRun.background);
});

it('panics when a protocol decoder returns early before reading the HTTP body to native done', async () => {
  const earlyReturnPipeline = makeChatPipeline(async function* (source) {
    for await (const frame of source) {
      if (frame.ok) {
        yield { ok: true, value: { choices: [] } };
        return;
      }
    }
  });
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
      c.enqueue(new TextEncoder().encode('data: {"choices":[]}\n\n'));
    },
  });
  const earlyRun = runWith(earlyReturnPipeline, chatRequest, async () => eventStreamResponse(body));
  const answer = await earlyRun.call;
  if (answer.outcome.kind !== 'stream') throw new Error('Expected stream outcome');
  const cursor = earlyRun.host.read(answer.outcome.stream);
  expect(await cursor.next()).toEqual({ done: false, value: { ok: true, value: { choices: [] } } });
  await expect(cursor.next()).rejects.toThrow('The protocol decoder returned before reading the HTTP body to native done');
  controller.close();
  earlyRun.host.discard(earlyRun.call);
  earlyRun.host.close();
  await Promise.all(earlyRun.background);

  const swallowedErrPipeline = makeChatPipeline(async function* (source) {
    for await (const frame of source) {
      if (!frame.ok) return;
      yield { ok: true, value: { choices: [] } };
    }
  });
  const transportErr = new HttpTransportError(new Error('mid-stream reset'));
  const swallowedBody = new ReadableStream<Uint8Array>({
    start(c) { c.error(transportErr); },
  });
  const swallowedRun = runWith(swallowedErrPipeline, chatRequest, async () => eventStreamResponse(swallowedBody));
  const swallowedAnswer = await swallowedRun.call;
  if (swallowedAnswer.outcome.kind !== 'stream') throw new Error('Expected stream outcome');
  const swallowedCursor = swallowedRun.host.read(swallowedAnswer.outcome.stream);
  await expect(swallowedCursor.next()).rejects.toThrow('The protocol decoder returned normally after receiving an HTTP body error');
  swallowedRun.host.discard(swallowedRun.call);
  swallowedRun.host.close();
  await Promise.all(swallowedRun.background);
});

it('publishes decoded SSE events cleanly to native done with zero background work', async () => {
  const okRun = runWith(chatPipeline, chatRequest, async () => eventStreamResponse('data: {"choices":[]}\n\n'));
  const answer = await okRun.call;
  expect(answer.http).toMatchObject({ status: 200, body: null });
  if (answer.outcome.kind !== 'stream') throw new Error('Expected stream outcome');
  const cursor = okRun.host.read(answer.outcome.stream);
  expect(await cursor.next()).toEqual({ done: false, value: { ok: true, value: { choices: [] } } });
  expect(await cursor.next()).toEqual({ done: true, value: undefined });
  expect(okRun.background).toHaveLength(0);
  okRun.host.discard(okRun.call);
  okRun.host.close();
});

it('rejects a pre-buffered Uint8Array body when a streaming response is required', async () => {
  const bufferedStage = chatSpace.defineStage({
    name: 'test.buffered-stream-reject',
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        payload: required<UpstreamPayload<'openaiChatCompletions'>>(),
      },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
      },
    },
    async execute(_facts, scope) {
      const parsed = await parseUpstreamStream(
        {
          status: 200,
          statusText: 'OK',
          headers: [['content-type', 'text/event-stream']],
          body: new TextEncoder().encode('data: [DONE]\n\n'),
        },
        scope,
        decodeOpenAIChatCompletionsStream,
        formatError,
        TEST_ERROR_BODY_LIMIT,
      );
      return { http: parsed.http, outcome: parsed.outcome };
    },
  });
  const pipeline = chatSpace.compose('test.buffered-stream', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModelSnapshot>(),
      payload: required<UpstreamPayload<'openaiChatCompletions'>>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
    },
    stages: [],
    ending: bufferedStage,
  });
  const { host, call } = runWith(pipeline, chatRequest, async () => { throw new Error('unused'); });
  await expect(call).rejects.toThrow('A streaming upstream response requires an unopened HTTP body stream');
  host.close();
});
