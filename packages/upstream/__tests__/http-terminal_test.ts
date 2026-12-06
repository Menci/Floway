import { describe, expect, test } from 'vitest';

import {
  composeUpstreamPipeline,
  httpTerminal,
  NON_BILLABLE_UPSTREAM_OPS,
  textProtocolError,
  upstreamBaseFacts,
  type HttpResponseFact,
  type PreparedUpstreamHttpRequest,
  type UpstreamOp,
  type UpstreamPipeline,
  type UpstreamPipelineEntryFacts,
  type UpstreamPipelineExitFacts,
  type UpstreamServices,
  type UpstreamStreamError,
} from '../src/pipeline/index.ts';
import {
  compile,
  createHostScope,
  err,
  getHeaders,
  required,
  secret,
  type HostScope,
  type HttpHeaders,
  type Result,
} from '@floway-dev/pipeline';
import { decodeAnthropicMessagesStream } from '@floway-dev/protocols/anthropic-messages';
import { decodeOpenAIChatCompletionsStream } from '@floway-dev/protocols/openai-chat-completions';
import { decodeOpenAICompletionsStream } from '@floway-dev/protocols/openai-completions';
import {
  runTerminalStageContract,
  stubUpstreamModel,
  stubUpstreamServices,
  stubUpstreamSnapshot,
} from '@floway-dev/test-utils';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const runUpstreamPipeline = async <Op extends UpstreamOp>(
  pipeline: UpstreamPipeline<Op, UpstreamServices>,
  facts: UpstreamPipelineEntryFacts<Op>,
  services: UpstreamServices,
  options: {
    readonly signal?: AbortSignal;
    readonly onAnswer?: (answer: UpstreamPipelineExitFacts<Op>, host: HostScope) => void | Promise<void>;
  } = {},
): Promise<{
  readonly answer: UpstreamPipelineExitFacts<Op>;
  readonly background: readonly PromiseSettledResult<unknown>[];
}> => {
  const compiled = compile(pipeline);
  const bgTasks: Promise<unknown>[] = [];
  const controller = new AbortController();
  const host = createHostScope({
    signal: options.signal ?? controller.signal,
    waitUntil: promise => {
      bgTasks.push(promise);
    },
  });

  let call: Promise<UpstreamPipelineExitFacts<Op>> | null = null;
  let answer!: UpstreamPipelineExitFacts<Op>;
  let completed = false;
  try {
    call = host.run(compiled, facts, { services });
    answer = await call;
    if (options.onAnswer !== undefined) await options.onAnswer(answer, host);
    completed = true;
  } finally {
    if (call !== null) host.cancel(call);
    if (completed) {
      host.close();
    } else {
      try {
        host.close();
      } catch {
        // Preserve original error.
      }
    }
  }

  const background = await Promise.allSettled(bgTasks);
  return { answer, background };
};

describe('httpTerminal', () => {
  test('unwraps Secret headers on the wire, preserves multi-value request and Set-Cookie response headers, and streams body bytes', async () => {
    let capturedUrl = '';
    let capturedMethod = '';
    let capturedHeaders: unknown;
    let capturedBody: Uint8Array | null = null;
    let capturedFlag: boolean | undefined;

    const services = stubUpstreamServices({
      fetcher: (_upstream, options) => async (url, init) => {
        capturedFlag = options?.capture;
        capturedUrl = url;
        capturedMethod = init.method ?? '';
        capturedHeaders = init.headers;
        capturedBody = init.body === undefined || init.body === null
          ? null
          : new Uint8Array(await new Response(init.body).arrayBuffer());

        const headers = new Headers();
        headers.set('content-type', 'application/json');
        headers.append('set-cookie', 'a=1; Path=/');
        headers.append('set-cookie', 'b=2; Path=/');
        return new Response(textEncoder.encode('{"ok":true}'), {
          status: 201,
          statusText: 'Created',
          headers,
        });
      },
    });

    const receivedChunks: Uint8Array[] = [];
    let receivedHead: HttpResponseFact | null = null;

    const { background } = await runTerminalStageContract({
      space: upstreamBaseFacts,
      stage: httpTerminal,
      entry: {
        'http.url': required,
        'http.method': required,
        'http.headers': required,
        'http.body': required,
        upstream: required,
      },
      exit: {
        'http.result': required,
      },
      facts: {
        'http.url': 'https://api.example.test/v1/test',
        'http.method': 'POST',
        'http.headers': [
          ['authorization', secret('Bearer super-secret-token')],
          ['x-multi', 'first'],
          ['x-multi', 'second'],
        ],
        'http.body': textEncoder.encode('payload-bytes'),
        upstream: stubUpstreamSnapshot(),
      },
      services,
      onAnswer: async (answer, host) => {
        expect(answer['http.result'].ok).toBe(true);
        if (!answer['http.result'].ok) return;
        receivedHead = answer['http.result'].value.head;
        const body = answer['http.result'].value.body;
        expect(body).not.toBeNull();
        if (body === null) return;
        for await (const item of host.openStream(body)) {
          expect(item.ok).toBe(true);
          if (item.ok) receivedChunks.push(item.value);
        }
      },
    });

    expect(capturedFlag).toBe(true);
    expect(capturedUrl).toBe('https://api.example.test/v1/test');
    expect(capturedMethod).toBe('POST');
    expect(capturedHeaders).toEqual([
      ['authorization', 'Bearer super-secret-token'],
      ['x-multi', 'first'],
      ['x-multi', 'second'],
    ]);
    expect(capturedBody).toEqual(textEncoder.encode('payload-bytes'));
    expect(receivedHead).not.toBeNull();
    expect(receivedHead!.status).toBe(201);
    expect(getHeaders(receivedHead!.headers, 'set-cookie')).toEqual(['a=1; Path=/', 'b=2; Path=/']);
    expect(textDecoder.decode(receivedChunks[0]!)).toBe('{"ok":true}');
    expect(background.every(item => item.status === 'fulfilled')).toBe(true);
  });
});

describe('composeUpstreamPipeline, readUpstreamBody, and parseStream', () => {
  test('maps pre-header transport failures to http: null and 502 upstream ProtocolError', async () => {
    const pipeline = composeUpstreamPipeline({
      op: 'rerank',
      prepare: ({ upstream }) => ({
        url: `https://${upstream.id}.example.test/rerank`,
        method: 'POST',
        headers: [['content-type', 'application/json']],
        body: textEncoder.encode('{}'),
      }),
      response: { mode: 'bytes' },
    });

    const services = stubUpstreamServices({
      fetcher: () => async () => {
        throw new Error('ECONNREFUSED');
      },
    });

    const { answer, background } = await runUpstreamPipeline(
      pipeline,
      {
        'http.headers': [],
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { sourceProtocol: 'cohere-v2', raw: {}, query: 'q', documents: ['d'] },
      },
      services,
    );

    expect(answer.http).toBeNull();
    expect(answer.outcome.kind).toBe('error');
    if (answer.outcome.kind === 'error') {
      expect(answer.outcome.error.source).toBe('upstream');
      expect(answer.outcome.error.status).toBe(502);
      expect(textDecoder.decode(answer.outcome.error.body ?? new Uint8Array())).toContain('ECONNREFUSED');
    }
    expect(background.every(item => item.status === 'fulfilled')).toBe(true);
  });

  test('preserves already-received HttpResponseFact on post-header body abort', async () => {
    const controller = new AbortController();
    const pipeline = composeUpstreamPipeline({
      op: 'rerank',
      prepare: () => ({
        url: 'https://api.example.test/rerank',
        method: 'POST',
        headers: [],
        body: null,
      }),
      response: { mode: 'bytes' },
    });

    const services = stubUpstreamServices({
      fetcher: () => async () => {
        let pulled = 0;
        const stream = new ReadableStream<Uint8Array>({
          pull(ctrl) {
            pulled += 1;
            if (pulled === 1) {
              ctrl.enqueue(textEncoder.encode('partial-'));
              queueMicrotask(() => controller.abort(new Error('client disconnected')));
            }
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'x-request-id': 'req-post-header' },
        });
      },
    });

    const { answer, background } = await runUpstreamPipeline(
      pipeline,
      {
        'http.headers': [],
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { sourceProtocol: 'cohere-v2', raw: {}, query: 'q', documents: ['d'] },
      },
      services,
      { signal: controller.signal },
    );

    expect(answer.http).not.toBeNull();
    expect(answer.http!.status).toBe(200);
    expect(getHeaders(answer.http!.headers, 'x-request-id')).toEqual(['req-post-header']);
    expect(answer.outcome.kind).toBe('error');
    if (answer.outcome.kind === 'error') {
      expect(answer.outcome.error.source).toBe('upstream');
      expect(answer.outcome.error.status).toBe(502);
    }
    expect(background.every(item => item.status === 'fulfilled')).toBe(true);
  });

  test('enforces readUpstreamBody byte cap, discards remaining stream cleanly, and returns 502 with head preserved', async () => {
    let readerCancelled = false;
    const pipeline = composeUpstreamPipeline({
      op: 'rerank',
      prepare: () => ({
        url: 'https://api.example.test/rerank',
        method: 'POST',
        headers: [],
        body: null,
      }),
      response: { mode: 'bytes', maxBodyBytes: 10 },
    });

    const services = stubUpstreamServices({
      fetcher: () => async () => {
        let count = 0;
        const stream = new ReadableStream<Uint8Array>({
          pull(ctrl) {
            count += 1;
            if (count <= 2) ctrl.enqueue(new Uint8Array(6));
            // Keep stream open after overflow until host teardown aborts it.
          },
          cancel() {
            readerCancelled = true;
          },
        });
        return new Response(stream, { status: 200, headers: { 'x-upstream': 'overflow-test' } });
      },
    });

    const { answer, background } = await runUpstreamPipeline(
      pipeline,
      {
        'http.headers': [],
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { sourceProtocol: 'cohere-v2', raw: {}, query: 'q', documents: ['d'] },
      },
      services,
    );

    expect(answer.http?.status).toBe(200);
    expect(answer.outcome.kind).toBe('error');
    if (answer.outcome.kind === 'error') {
      expect(answer.outcome.error.source).toBe('upstream');
      expect(answer.outcome.error.status).toBe(502);
      expect(textDecoder.decode(answer.outcome.error.body ?? new Uint8Array())).toContain('10 bytes');
    }
    expect(readerCancelled).toBe(true);
    expect(background.every(item => item.status === 'fulfilled')).toBe(true);
  });

  test('parseStream completes immediately on [DONE] and message_stop while HTTP body stays open, discarding remaining stream with zero custody leak', async () => {
    let chatCancelled = false;
    const chatPipeline = composeUpstreamPipeline({
      op: 'openaiChatCompletions',
      prepare: () => ({
        url: 'https://api.example.test/v1/chat/completions',
        method: 'POST',
        headers: [],
        body: null,
      }),
      response: {
        mode: 'stream',
        decode: (bytes, signal) => decodeOpenAIChatCompletionsStream(bytes, { signal }),
      },
    });

    const chatServices = stubUpstreamServices({
      fetcher: () => async () => {
        let sent = false;
        const stream = new ReadableStream<Uint8Array>({
          pull(ctrl) {
            if (!sent) {
              sent = true;
              ctrl.enqueue(textEncoder.encode(
                'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\n'
                + 'data: [DONE]\n\n',
              ));
            }
            // Deliberately keep stream open after [DONE] without closing.
          },
          cancel() {
            chatCancelled = true;
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream; charset=utf-8' },
        });
      },
    });

    const chatEvents: unknown[] = [];
    const chatRun = await runUpstreamPipeline(
      chatPipeline,
      {
        'http.headers': [],
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { model: 'm', messages: [{ role: 'user', content: 'hi' }] },
      },
      chatServices,
      {
        onAnswer: async (answer, host) => {
          expect(answer.outcome.kind).toBe('stream');
          if (answer.outcome.kind !== 'stream') return;
          for await (const item of host.openStream(answer.outcome.stream)) {
            expect(item.ok).toBe(true);
            if (item.ok) chatEvents.push(item.value);
          }
        },
      },
    );

    expect(chatEvents).toHaveLength(1);
    expect(chatCancelled).toBe(true);
    expect(chatRun.background.every(item => item.status === 'fulfilled')).toBe(true);

    let anthropicCancelled = false;
    const anthropicPipeline = composeUpstreamPipeline({
      op: 'anthropicMessages',
      prepare: () => ({
        url: 'https://api.example.test/v1/messages',
        method: 'POST',
        headers: [],
        body: null,
      }),
      response: {
        mode: 'stream',
        decode: (bytes, signal) => decodeAnthropicMessagesStream(bytes, { signal }),
      },
    });

    const anthropicServices = stubUpstreamServices({
      fetcher: () => async () => {
        let sent = false;
        const stream = new ReadableStream<Uint8Array>({
          pull(ctrl) {
            if (!sent) {
              sent = true;
              ctrl.enqueue(textEncoder.encode(
                'event: ping\ndata: {"type":"ping"}\n\n'
                + 'event: message_stop\ndata: {"type":"message_stop"}\n\n',
              ));
            }
          },
          cancel() {
            anthropicCancelled = true;
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      },
    });

    const anthropicEvents: string[] = [];
    const anthropicRun = await runUpstreamPipeline(
      anthropicPipeline,
      {
        'http.headers': [],
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: {
          body: { model: 'claude', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
          anthropicBeta: [],
        },
      },
      anthropicServices,
      {
        onAnswer: async (answer, host) => {
          expect(answer.outcome.kind).toBe('stream');
          if (answer.outcome.kind !== 'stream') return;
          for await (const item of host.openStream(answer.outcome.stream)) {
            expect(item.ok).toBe(true);
            if (item.ok) anthropicEvents.push(item.value.type);
          }
        },
      },
    );

    expect(anthropicEvents).toEqual(['ping', 'message_stop']);
    expect(anthropicCancelled).toBe(true);
    expect(anthropicRun.background.every(item => item.status === 'fulfilled')).toBe(true);
  });

  test('parseStream delivers local parse Err during an Ok chunk and cleans up reader on exit', async () => {
    const pipeline = composeUpstreamPipeline({
      op: 'openaiChatCompletions',
      prepare: () => ({
        url: 'https://api.example.test/v1/chat/completions',
        method: 'POST',
        headers: [],
        body: null,
      }),
      response: {
        mode: 'stream',
        decode: (bytes, signal) => decodeOpenAIChatCompletionsStream(bytes, { signal }),
      },
    });

    const services = stubUpstreamServices({
      fetcher: () => async () => new Response('data: {not-valid-json\n\ndata: [DONE]\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      }),
    });

    const items: Result<unknown, UpstreamStreamError>[] = [];
    const { background } = await runUpstreamPipeline(
      pipeline,
      {
        'http.headers': [],
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { model: 'm', messages: [{ role: 'user', content: 'hi' }] },
      },
      services,
      {
        onAnswer: async (answer, host) => {
          expect(answer.outcome.kind).toBe('stream');
          if (answer.outcome.kind !== 'stream') return;
          for await (const item of host.openStream(answer.outcome.stream)) {
            items.push(item);
          }
        },
      },
    );

    expect(items).toHaveLength(1);
    expect(items[0]?.ok).toBe(false);
    if (items[0] && !items[0].ok) expect(items[0].error.kind).toBe('parse');
    expect(background.every(item => item.status === 'fulfilled')).toBe(true);
  });

  test('composeUpstreamPipeline applies headerAllowlist only when configured, emits usageModelKey conditionally, and supports in-place prepare errors', async () => {
    let seenHeadersFiltered: HttpHeaders = [];
    const filteredPipeline = composeUpstreamPipeline({
      op: 'openaiEmbeddings',
      headerAllowlist: ['x-allowed', /^x-custom-/],
      prepare: facts => {
        seenHeadersFiltered = facts['http.headers'];
        return {
          url: 'https://api.example.test/v1/embeddings',
          method: 'POST',
          headers: facts['http.headers'],
          body: null,
          usageModelKey: 'dispatched-variant-model',
        };
      },
      response: { mode: 'json' },
    });

    const jsonOkServices = stubUpstreamServices({
      fetcher: () => async () => new Response('{"data":[]}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    });

    const filteredRun = await runUpstreamPipeline(
      filteredPipeline,
      {
        'http.headers': [
          ['X-Allowed', 'yes'],
          ['X-Custom-Trace', 'trace-1'],
          ['X-Blocked', 'no'],
        ],
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel({ upstreamModelId: 'base-model' }),
        payload: { model: 'base-model', input: 'hi' },
      },
      jsonOkServices,
    );

    expect(seenHeadersFiltered).toEqual([
      ['X-Allowed', 'yes'],
      ['X-Custom-Trace', 'trace-1'],
    ]);
    expect(filteredRun.answer.usageModelKey).toBe('dispatched-variant-model');
    expect(filteredRun.answer.outcome).toEqual({ kind: 'result', value: { data: [] } });

    // When dispatched key matches model.upstreamModelId, usageModelKey is omitted.
    const sameKeyRun = await runUpstreamPipeline(
      filteredPipeline,
      {
        'http.headers': [],
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel({ upstreamModelId: 'dispatched-variant-model' }),
        payload: { model: 'dispatched-variant-model', input: 'hi' },
      },
      jsonOkServices,
    );
    expect('usageModelKey' in sameKeyRun.answer).toBe(false);

    // On error outcomes, usageModelKey is omitted even when prepare supplied a different key.
    const errorServices = stubUpstreamServices({
      fetcher: () => async () => new Response('{"error":"bad"}', {
        status: 400,
        headers: { 'content-type': 'application/json' },
      }),
    });
    const errorRun = await runUpstreamPipeline(
      filteredPipeline,
      {
        'http.headers': [],
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel({ upstreamModelId: 'base-model' }),
        payload: { model: 'base-model', input: 'hi' },
      },
      errorServices,
    );
    expect(errorRun.answer.outcome.kind).toBe('error');
    expect('usageModelKey' in errorRun.answer).toBe(false);

    // Without headerAllowlist, inbound headers pass straight into prepare unchanged.
    let seenHeadersUnfiltered: HttpHeaders = [];
    const unfilteredPipeline = composeUpstreamPipeline({
      op: 'openaiEmbeddings',
      prepare: facts => {
        seenHeadersUnfiltered = facts['http.headers'];
        return {
          url: 'https://api.example.test/v1/embeddings',
          method: 'POST',
          headers: [['content-type', 'application/json']],
          body: null,
        };
      },
      response: { mode: 'json' },
    });
    await runUpstreamPipeline(
      unfilteredPipeline,
      {
        'http.headers': [['x-anything', '1']],
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { model: 'm', input: 'hi' },
      },
      jsonOkServices,
    );
    expect(seenHeadersUnfiltered).toEqual([['x-anything', '1']]);

    // In-place prepare error short-circuits before httpTerminal without dialing.
    let fetchCalled = false;
    const rejectPipeline = composeUpstreamPipeline({
      op: 'openaiEmbeddings',
      prepare: () => err(textProtocolError(400, 'invalid input', 'local')),
      response: { mode: 'json' },
    });
    const rejectRun = await runUpstreamPipeline(
      rejectPipeline,
      {
        'http.headers': [],
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { model: 'm', input: 'hi' },
      },
      stubUpstreamServices({
        fetcher: () => async () => {
          fetchCalled = true;
          return new Response('should not run');
        },
      }),
    );
    expect(fetchCalled).toBe(false);
    expect(rejectRun.answer.http).toBeNull();
    expect(rejectRun.answer.outcome.kind).toBe('error');
    if (rejectRun.answer.outcome.kind === 'error') {
      expect(rejectRun.answer.outcome.error.source).toBe('local');
      expect(rejectRun.answer.outcome.error.status).toBe(400);
    }
  });

  test('omits usageModelKey on non-billable operations even if a shared prep helper supplies one at runtime', async () => {
    expect(NON_BILLABLE_UPSTREAM_OPS.has('anthropicMessagesCountTokens')).toBe(true);
    expect(NON_BILLABLE_UPSTREAM_OPS.has('geminiGenerateContentCountTokens')).toBe(true);
    expect(NON_BILLABLE_UPSTREAM_OPS.has('alphaSearch')).toBe(true);

    // Shared prep helper simulating an accidental runtime usageModelKey on a non-billable op.
    const sharedPrepare = () => ({
      url: 'https://api.example.test/v1/messages/count_tokens',
      method: 'POST',
      headers: [['content-type', 'application/json']],
      body: null,
      usageModelKey: 'different-dispatched-model',
    } as unknown as PreparedUpstreamHttpRequest<'anthropicMessagesCountTokens'>);

    const countTokensPipeline = composeUpstreamPipeline({
      op: 'anthropicMessagesCountTokens',
      prepare: sharedPrepare,
      response: { mode: 'json' },
    });

    const countRun = await runUpstreamPipeline(
      countTokensPipeline,
      {
        'http.headers': [],
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel({ upstreamModelId: 'base-model' }),
        payload: {
          body: { model: 'base-model', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
          anthropicBeta: [],
        },
      },
      stubUpstreamServices({
        fetcher: () => async () => new Response('{"input_tokens":12}', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      }),
    );

    expect(countRun.answer.outcome).toEqual({ kind: 'result', value: { input_tokens: 12 } });
    expect('usageModelKey' in countRun.answer).toBe(false);

    const alphaSearchPipeline = composeUpstreamPipeline({
      op: 'alphaSearch',
      prepare: () => ({
        url: 'https://api.example.test/v1/search',
        method: 'POST',
        headers: [],
        body: null,
        usageModelKey: 'different-search-model',
      } as unknown as PreparedUpstreamHttpRequest<'alphaSearch'>),
      response: { mode: 'bytes' },
    });

    const searchRun = await runUpstreamPipeline(
      alphaSearchPipeline,
      {
        'http.headers': [],
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel({ upstreamModelId: 'search-base' }),
        payload: { query: 'floway' },
      },
      stubUpstreamServices({
        fetcher: () => async () => new Response('{"results":[]}', { status: 200 }),
      }),
    );

    expect(searchRun.answer.outcome.kind).toBe('result');
    expect('usageModelKey' in searchRun.answer).toBe(false);
  });

  test('consumer breaking out of for-await immediately on terminal Err drains cleanly with zero custody leak', async () => {
    let readerCancelled = false;
    const pipeline = composeUpstreamPipeline({
      op: 'openaiChatCompletions',
      prepare: () => ({
        url: 'https://api.example.test/v1/chat/completions',
        method: 'POST',
        headers: [],
        body: null,
      }),
      response: {
        mode: 'stream',
        decode: (bytes, signal) => decodeOpenAIChatCompletionsStream(bytes, { signal }),
      },
    });

    const services = stubUpstreamServices({
      fetcher: () => async () => {
        let sent = false;
        const stream = new ReadableStream<Uint8Array>({
          pull(ctrl) {
            if (!sent) {
              sent = true;
              ctrl.enqueue(textEncoder.encode('data: {malformed\n\n'));
            }
          },
          cancel() {
            readerCancelled = true;
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      },
    });

    let observedErrorKind = '';
    const { background } = await runUpstreamPipeline(
      pipeline,
      {
        'http.headers': [],
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { model: 'm', messages: [{ role: 'user', content: 'hi' }] },
      },
      services,
      {
        onAnswer: async (answer, host) => {
          expect(answer.outcome.kind).toBe('stream');
          if (answer.outcome.kind !== 'stream') return;
          for await (const item of host.openStream(answer.outcome.stream)) {
            if (!item.ok) {
              observedErrorKind = item.error.kind;
              break;
            }
          }
        },
      },
    );

    expect(observedErrorKind).toBe('parse');
    expect(readerCancelled).toBe(true);
    expect(background.every(item => item.status === 'fulfilled')).toBe(true);
  });

  test('propagates mid-stream httpTerminal transport Err cleanly through parseStream', async () => {
    const pipeline = composeUpstreamPipeline({
      op: 'openaiChatCompletions',
      prepare: () => ({
        url: 'https://api.example.test/v1/chat/completions',
        method: 'POST',
        headers: [],
        body: null,
      }),
      response: {
        mode: 'stream',
        decode: (bytes, signal) => decodeOpenAIChatCompletionsStream(bytes, { signal }),
      },
    });

    const services = stubUpstreamServices({
      fetcher: () => async () => {
        let pulls = 0;
        const stream = new ReadableStream<Uint8Array>({
          pull(ctrl) {
            pulls += 1;
            if (pulls === 1) {
              ctrl.enqueue(textEncoder.encode(
                'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"content":"part"}}]}\n\n',
              ));
              return;
            }
            ctrl.error(new Error('socket reset mid-stream'));
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      },
    });

    const items: Result<unknown, UpstreamStreamError>[] = [];
    const { background } = await runUpstreamPipeline(
      pipeline,
      {
        'http.headers': [],
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { model: 'm', messages: [{ role: 'user', content: 'hi' }] },
      },
      services,
      {
        onAnswer: async (answer, host) => {
          expect(answer.outcome.kind).toBe('stream');
          if (answer.outcome.kind !== 'stream') return;
          for await (const item of host.openStream(answer.outcome.stream)) {
            items.push(item);
          }
        },
      },
    );

    expect(items).toHaveLength(2);
    expect(items[0]?.ok).toBe(true);
    expect(items[1]?.ok).toBe(false);
    if (items[1] && !items[1].ok) {
      expect(items[1].error.kind).toBe('transport');
      if (items[1].error.kind === 'transport') {
        expect(items[1].error.error.kind).toBe('transport');
        if (items[1].error.error.kind === 'transport') {
          expect(items[1].error.error.message).toContain('socket reset mid-stream');
        }
      }
    }
    expect(background.every(item => item.status === 'fulfilled')).toBe(true);
  });

  test('stream-or-json mode selects stream for SSE and JSON for non-SSE responses', async () => {
    const pipeline = composeUpstreamPipeline({
      op: 'openaiCompletions',
      prepare: () => ({
        url: 'https://api.example.test/v1/completions',
        method: 'POST',
        headers: [],
        body: null,
      }),
      response: {
        mode: 'stream-or-json',
        decode: (bytes, signal) => decodeOpenAICompletionsStream(bytes, { signal }),
      },
    });

    const jsonRun = await runUpstreamPipeline(
      pipeline,
      {
        'http.headers': [],
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { model: 'm', prompt: 'hi' },
      },
      stubUpstreamServices({
        fetcher: () => async () => new Response(
          JSON.stringify({ id: 'cmpl-1', object: 'text_completion', created: 1, model: 'm', choices: [{ index: 0, text: 'hello', finish_reason: 'stop' }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      }),
    );
    expect(jsonRun.answer.outcome.kind).toBe('result');

    const streamTexts: string[] = [];
    await runUpstreamPipeline(
      pipeline,
      {
        'http.headers': [],
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { model: 'm', prompt: 'hi', stream: true },
      },
      stubUpstreamServices({
        fetcher: () => async () => new Response(
          'data: {"id":"cmpl-2","object":"text_completion","created":1,"model":"m","choices":[{"index":0,"text":"streamed","finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        ),
      }),
      {
        onAnswer: async (answer, host) => {
          expect(answer.outcome.kind).toBe('stream');
          if (answer.outcome.kind !== 'stream') return;
          for await (const item of host.openStream(answer.outcome.stream)) {
            if (item.ok && 'choices' in item.value) streamTexts.push(item.value.choices[0]?.text ?? '');
          }
        },
      },
    );
    expect(streamTexts).toEqual(['streamed']);
  });
});
