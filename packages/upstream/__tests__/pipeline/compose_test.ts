import { describe, expect, test } from 'vitest';

import {
  composeUpstreamPipeline,
  type PreparedUpstreamHttpRequest,
} from '../../src/pipeline/compose.ts';
import { textProtocolError } from '../../src/pipeline/http.ts';
import {
  NON_BILLABLE_UPSTREAM_OPS,
  type UpstreamOp,
  type UpstreamStreamError,
} from '../../src/pipeline/ops.ts';
import type {
  UpstreamPipeline,
  UpstreamPipelineRequest,
  UpstreamPipelineResponse,
  UpstreamServices,
} from '../../src/pipeline/space.ts';
import { createFilterHeadersStage } from '../../src/pipeline/stages/filter-headers.ts';
import {
  compile,
  createHostScope,
  err,
  getHeaders,
  isStream,
  type HostScope,
  type HttpHeaders,
  type Result,
} from '@floway-dev/pipeline';
import {
  stubUpstreamModel,
  stubUpstreamServices,
  stubUpstreamSnapshot,
} from '@floway-dev/test-utils';

const textEncoder = new TextEncoder();

const runUpstreamPipeline = async <Op extends UpstreamOp>(
  pipeline: UpstreamPipeline<Op, UpstreamServices>,
  request: UpstreamPipelineRequest<Op>,
  services: UpstreamServices,
  options: {
    readonly signal?: AbortSignal;
    readonly onResponse?: (response: UpstreamPipelineResponse<Op>, host: HostScope) => void | Promise<void>;
  } = {},
): Promise<{
  readonly response: UpstreamPipelineResponse<Op>;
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

  let call: Promise<UpstreamPipelineResponse<Op>> | null = null;
  let response!: UpstreamPipelineResponse<Op>;
  let completed = false;
  try {
    call = host.run(compiled, request, services);
    response = await call;
    if (options.onResponse !== undefined) await options.onResponse(response, host);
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
  return { response, background };
};

describe('composeUpstreamPipeline, read-http-response, and decode-protocol-response', () => {
  test('maps pre-header transport failures to http.head: null and 502 upstream ProtocolError', async () => {
    const pipeline = composeUpstreamPipeline({
      op: 'rerank',
      prepare: ({ upstream }) => ({
        url: `https://${upstream.id}.example.test/rerank`,
        method: 'POST',
        headers: [['content-type', 'application/json']],
        body: { kind: 'json', value: {} },
      }),
    });

    const services = stubUpstreamServices({
      fetcher: () => async () => {
        throw new Error('ECONNREFUSED');
      },
    });

    const { response, background } = await runUpstreamPipeline(
      pipeline,
      {
        'http.headers': [],
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { sourceProtocol: 'cohere-v2', raw: {}, query: 'q', documents: ['d'] },
      },
      services,
    );

    expect(response['http.head']).toBeNull();
    expect(response.response.ok).toBe(false);
    if (!response.response.ok) {
      expect(response.response.error.source).toBe('upstream');
      expect(response.response.error.status).toBe(502);
      expect(response.response.error.body).toMatchObject({ kind: 'text' });
      if (response.response.error.body.kind === 'text') {
        expect(response.response.error.body.text).toContain('ECONNREFUSED');
      }
    }
    expect(background.every(item => item.status === 'fulfilled')).toBe(true);
  });

  test('preserves already-received HttpResponseHead on post-header body abort with local error source', async () => {
    const controller = new AbortController();
    const pipeline = composeUpstreamPipeline({
      op: 'rerank',
      prepare: () => ({
        url: 'https://api.example.test/rerank',
        method: 'POST',
        headers: [],
        body: { kind: 'none' },
      }),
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

    const { response, background } = await runUpstreamPipeline(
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

    expect(response['http.head']).not.toBeNull();
    expect(response['http.head']!.status).toBe(200);
    expect(getHeaders(response['http.head']!.headers, 'x-request-id')).toEqual(['req-post-header']);
    expect(response.response.ok).toBe(false);
    if (!response.response.ok) {
      expect(response.response.error.source).toBe('local');
      expect(response.response.error.body).toEqual({ kind: 'text', text: 'client disconnected' });
    }
    expect(background.every(item => item.status === 'fulfilled')).toBe(true);
  });

  test('truncates oversized non-SSE bodies into a 1024-char diagnostic snippet and discards unexpected SSE on scalar ops cleanly', async () => {
    const chatPipeline = composeUpstreamPipeline({
      op: 'openaiChatCompletions',
      prepare: () => ({
        url: 'https://api.example.test/v1/chat/completions',
        method: 'POST',
        headers: [],
        body: { kind: 'none' },
      }),
    });

    const htmlServices = stubUpstreamServices({
      fetcher: () => async () => new Response(`<html><body>${'E'.repeat(20_000)}</body></html>`, {
        status: 200,
        headers: { 'content-type': 'text/html' },
      }),
    });

    const { response, background } = await runUpstreamPipeline(
      chatPipeline,
      {
        'http.headers': [],
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { model: 'm', messages: [{ role: 'user', content: 'hi' }] },
      },
      htmlServices,
    );

    expect(response['http.head']?.status).toBe(200);
    expect(response.response.ok).toBe(false);
    if (!response.response.ok) {
      expect(response.response.error.source).toBe('upstream');
      expect(response.response.error.status).toBe(502);
      expect(response.response.error.body.kind).toBe('text');
      if (response.response.error.body.kind === 'text') {
        expect(response.response.error.body.text).toContain('text/html');
        expect(response.response.error.body.text).toContain('<html><body>EEEE');
        expect(response.response.error.body.text).toContain('...[truncated]');
      }
    }
    expect(background.every(item => item.status === 'fulfilled')).toBe(true);

    // Scalar-only op receiving unexpected 200 text/event-stream must discard the SSE resource cleanly.
    let scalarSseCancelled = false;
    const embeddingsPipeline = composeUpstreamPipeline({
      op: 'openaiEmbeddings',
      prepare: () => ({
        url: 'https://api.example.test/v1/embeddings',
        method: 'POST',
        headers: [],
        body: { kind: 'none' },
      }),
    });
    const sseServices = stubUpstreamServices({
      fetcher: () => async () => new Response(
        new ReadableStream<Uint8Array>({
          cancel() {
            scalarSseCancelled = true;
          },
        }),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      ),
    });

    const scalarRun = await runUpstreamPipeline(
      embeddingsPipeline,
      {
        'http.headers': [],
        upstream: stubUpstreamSnapshot(),
        model: stubUpstreamModel(),
        payload: { model: 'm', input: 'hi' },
      },
      sseServices,
    );
    expect(scalarRun.response.response.ok).toBe(false);
    expect(scalarSseCancelled).toBe(true);
    expect(scalarRun.background.every(item => item.status === 'fulfilled')).toBe(true);
  });

  test('completes stream immediately on [DONE] and message_stop while HTTP body stays open, discarding remaining stream with zero custody leak', async () => {
    let chatCancelled = false;
    const chatPipeline = composeUpstreamPipeline({
      op: 'openaiChatCompletions',
      prepare: () => ({
        url: 'https://api.example.test/v1/chat/completions',
        method: 'POST',
        headers: [],
        body: { kind: 'none' },
      }),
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
        onResponse: async (res, host) => {
          expect(res.response.ok).toBe(true);
          if (!res.response.ok) return;
          for await (const item of host.open(res.response.value)) {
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
        body: { kind: 'none' },
      }),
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
        onResponse: async (res, host) => {
          expect(res.response.ok).toBe(true);
          if (!res.response.ok) return;
          for await (const item of host.open(res.response.value)) {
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

  test('delivers local parse Err during an Ok chunk and cleans up reader on exit', async () => {
    const pipeline = composeUpstreamPipeline({
      op: 'openaiChatCompletions',
      prepare: () => ({
        url: 'https://api.example.test/v1/chat/completions',
        method: 'POST',
        headers: [],
        body: { kind: 'none' },
      }),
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
        onResponse: async (res, host) => {
          expect(res.response.ok).toBe(true);
          if (!res.response.ok) return;
          for await (const item of host.open(res.response.value)) {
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

  test('applies createFilterHeadersStage in before, emits usageModelKey conditionally, and supports in-place prepare errors', async () => {
    let seenHeadersFiltered: HttpHeaders = [];
    const filteredPipeline = composeUpstreamPipeline({
      op: 'openaiEmbeddings',
      before: [createFilterHeadersStage(['x-allowed', /^x-custom-/])],
      prepare: req => {
        seenHeadersFiltered = req['http.headers'];
        return {
          url: 'https://api.example.test/v1/embeddings',
          method: 'POST',
          headers: req['http.headers'],
          body: { kind: 'none' },
          usageModelKey: 'dispatched-variant-model',
        };
      },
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
    expect(filteredRun.response.usageModelKey).toBe('dispatched-variant-model');
    expect(filteredRun.response.response).toEqual({ ok: true, value: { data: [] } });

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
    expect('usageModelKey' in sameKeyRun.response).toBe(false);

    // On error responses, usageModelKey is omitted even when prepare supplied a different key.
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
    expect(errorRun.response.response.ok).toBe(false);
    expect('usageModelKey' in errorRun.response).toBe(false);

    // Without header filter stage, inbound headers pass straight into prepare unchanged.
    let seenHeadersUnfiltered: HttpHeaders = [];
    const unfilteredPipeline = composeUpstreamPipeline({
      op: 'openaiEmbeddings',
      prepare: req => {
        seenHeadersUnfiltered = req['http.headers'];
        return {
          url: 'https://api.example.test/v1/embeddings',
          method: 'POST',
          headers: [['content-type', 'application/json']],
          body: { kind: 'none' },
        };
      },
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

    // In-place prepare error short-circuits before sendHttpStage without dialing.
    let fetchCalled = false;
    const rejectPipeline = composeUpstreamPipeline({
      op: 'openaiEmbeddings',
      prepare: () => err(textProtocolError(400, 'invalid input', 'local')),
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
    expect(rejectRun.response['http.head']).toBeNull();
    expect(rejectRun.response.response.ok).toBe(false);
    if (!rejectRun.response.response.ok) {
      expect(rejectRun.response.response.error.source).toBe('local');
      expect(rejectRun.response.response.error.status).toBe(400);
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
      body: { kind: 'none' },
      usageModelKey: 'different-dispatched-model',
    } as unknown as PreparedUpstreamHttpRequest<'anthropicMessagesCountTokens'>);

    const countTokensPipeline = composeUpstreamPipeline({
      op: 'anthropicMessagesCountTokens',
      prepare: sharedPrepare,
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

    expect(countRun.response.response).toEqual({ ok: true, value: { input_tokens: 12 } });
    expect('usageModelKey' in countRun.response).toBe(false);

    const alphaSearchPipeline = composeUpstreamPipeline({
      op: 'alphaSearch',
      prepare: () => ({
        url: 'https://api.example.test/v1/search',
        method: 'POST',
        headers: [],
        body: { kind: 'none' },
        usageModelKey: 'different-search-model',
      } as unknown as PreparedUpstreamHttpRequest<'alphaSearch'>),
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

    expect(searchRun.response.response).toEqual({ ok: true, value: { kind: 'json', value: { results: [] } } });
    expect('usageModelKey' in searchRun.response).toBe(false);
  });

  test('consumer breaking out of for-await immediately on terminal Err drains cleanly with zero custody leak', async () => {
    let readerCancelled = false;
    const pipeline = composeUpstreamPipeline({
      op: 'openaiChatCompletions',
      prepare: () => ({
        url: 'https://api.example.test/v1/chat/completions',
        method: 'POST',
        headers: [],
        body: { kind: 'none' },
      }),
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
        onResponse: async (res, host) => {
          expect(res.response.ok).toBe(true);
          if (!res.response.ok) return;
          for await (const item of host.open(res.response.value)) {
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

  test('propagates mid-stream sendHttpStage transport Err cleanly through stream decoding', async () => {
    const pipeline = composeUpstreamPipeline({
      op: 'openaiChatCompletions',
      prepare: () => ({
        url: 'https://api.example.test/v1/chat/completions',
        method: 'POST',
        headers: [],
        body: { kind: 'none' },
      }),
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
        onResponse: async (res, host) => {
          expect(res.response.ok).toBe(true);
          if (!res.response.ok) return;
          for await (const item of host.open(res.response.value)) {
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
        body: { kind: 'none' },
      }),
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
    expect(jsonRun.response.response.ok).toBe(true);
    if (jsonRun.response.response.ok) {
      expect(isStream(jsonRun.response.response.value)).toBe(false);
    }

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
        onResponse: async (res, host) => {
          expect(res.response.ok).toBe(true);
          if (!res.response.ok || !isStream(res.response.value)) return;
          for await (const item of host.open(res.response.value)) {
            if (item.ok && 'choices' in item.value) streamTexts.push(item.value.choices[0]?.text ?? '');
          }
        },
      },
    );
    expect(streamTexts).toEqual(['streamed']);
  });
});
