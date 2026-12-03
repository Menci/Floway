import { describe, expect, it, vi } from 'vitest';

import {
  composeUpstreamPipeline,
  createHeaderFilterStage,
  createParseResponseStage,
  createUpstreamDialStage,
  defaultParseResponseConfig,
  encodeJsonBody,
  httpTerminal,
  parseResponse,
  recordUpstreamMetric,
  recordUpstreamMetrics,
  runScheduledUsageRefresh,
  toUpstreamSnapshot,
  upstreamEntrySlots,
  upstreamExitSlots,
  upstreamOperationFacts,
  type Fetcher,
  type UpstreamModel,
  type UpstreamRecord,
  type UpstreamRequestEntry,
  type UpstreamRuntimeRepo,
  type UpstreamServices,
  type UpstreamSnapshot,
} from '../src/index.ts';
import { getHeader, type HttpHeaders, type HttpResponseFact, type HttpTransportResult } from '@floway-dev/http';
import { asEntry, required, secret, type Entry } from '@floway-dev/pipeline';
import { isRawNumber, type JsonObject } from '@floway-dev/protocols/common';
import {
  collectManagedStream,
  createTestHostScope,
  PIPELINE_CANARY_KEY,
  stubUpstreamModel,
  stubUpstreamRuntimeRepo,
  stubUpstreamServices,
  stubUpstreamSnapshot,
  withCanaryExit,
  withCanaryResponse,
  withCanarySpace,
} from '@floway-dev/test-utils';

const textEncoder = new TextEncoder();

const makeServices = (fetcherImpl: Fetcher): UpstreamServices =>
  stubUpstreamServices({ fetcher: async () => fetcherImpl });

const makeEntryFacts = <Payload>(
  payload: Payload,
  overrides: {
    readonly headers?: HttpHeaders;
    readonly upstream?: UpstreamSnapshot;
    readonly model?: UpstreamModel;
  } = {},
) => ({
  'http.headers': overrides.headers ?? [],
  upstream: overrides.upstream ?? stubUpstreamSnapshot(),
  model: overrides.model ?? stubUpstreamModel(),
  payload,
});

const sseStream = (chunks: readonly string[]): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(textEncoder.encode(chunk));
      }
      controller.close();
    },
  });

describe('httpTerminal and parseStream / parseResponse pipeline contracts', () => {
  it('maps pre-header transport throws to http: null and 502 upstream ProtocolError without abort tags', async () => {
    class ProxyDialError extends Error {
      override readonly name = 'ProxyDialError';
    }

    const pipeline = composeUpstreamPipeline({
      name: 'test:pre-header-error',
      op: 'openaiChatCompletions',
      prepare: ({ payload }) => ({
        ok: true,
        value: {
          url: 'https://api.example.test/v1/chat/completions',
          headers: [['content-type', 'application/json']],
          body: encodeJsonBody(payload),
        },
      }),
    });
    const entry = asEntry(pipeline);

    const { host, errors, settle } = createTestHostScope();
    const call = host.run(
      entry,
      makeEntryFacts({ model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }] }),
      {
        services: makeServices(async () => {
          throw new ProxyDialError('ECONNREFUSED upstream');
        }),
      },
    );

    const result = await call;
    expect(result.http).toBeNull();
    expect(result.outcome).toEqual({
      kind: 'error',
      error: {
        body: 'ECONNREFUSED upstream',
        source: 'upstream',
        status: 502,
      },
    });
    expect(Object.hasOwn(result, 'usageModelKey')).toBe(false);

    host.discard(call);
    host.close();
    await settle();
    expect(errors).toEqual([]);
  });

  it('short-circuits pre-aborted calls before resolving services.fetcher', async () => {
    const fetcherFactory = vi.fn<UpstreamServices['fetcher']>(async () => async () => new Response('unused'));
    const entry = asEntry(composeUpstreamPipeline({
      name: 'test:pre-aborted',
      op: 'openaiEmbeddings',
      prepare: ({ payload }) => ({
        ok: true,
        value: {
          url: 'https://api.example.test/v1/embeddings',
          headers: [],
          body: encodeJsonBody(payload),
        },
      }),
    }));

    const { host, abort, errors, settle } = createTestHostScope();
    abort(new Error('client cancelled before dial'));

    const call = host.run(
      entry,
      makeEntryFacts({ model: 'text-embedding-3-small', input: 'hello' }),
      { services: stubUpstreamServices({ fetcher: fetcherFactory }) },
    );

    const result = await call;
    expect(fetcherFactory).not.toHaveBeenCalled();
    expect(host.signal.aborted).toBe(true);
    expect(result.http).toBeNull();
    expect(result.outcome).toEqual({
      kind: 'error',
      error: {
        body: 'client cancelled before dial',
        source: 'upstream',
        status: 502,
      },
    });

    host.discard(call);
    host.close();
    await settle();
    expect(errors).toEqual([]);
  });

  it('preserves received http head (body: null) on post-header body abort for non-2xx and 2xx scalar responses', async () => {
    for (const status of [503, 200] as const) {
      const pullBlocked = Promise.withResolvers<void>();
      let reads = 0;
      const bodyStream = new ReadableStream<Uint8Array>({
        pull(controller) {
          reads += 1;
          if (reads === 1) {
            controller.enqueue(textEncoder.encode('{"partial":'));
            return;
          }
          pullBlocked.resolve();
          return new Promise<void>(() => {});
        },
      });

      const entry = asEntry(composeUpstreamPipeline({
        name: `test:post-header-abort-${status}`,
        op: 'openaiEmbeddings',
        prepare: ({ payload }) => ({
          ok: true,
          value: {
            url: 'https://api.example.test/v1/embeddings',
            headers: [],
            body: encodeJsonBody(payload),
          },
        }),
      }));

      const { host, abort, errors, settle } = createTestHostScope();
      const call = host.run(
        entry,
        makeEntryFacts({ model: 'embed-1', input: 'a' }),
        {
          services: makeServices(async () => new Response(bodyStream, {
            status,
            headers: { 'content-type': 'application/json', 'x-trace-id': `trace-${status}` },
          })),
        },
      );

      await pullBlocked.promise;
      abort(new Error('disconnect mid-body'));

      const result = await call;
      expect(host.signal.aborted).toBe(true);
      expect(result.http).not.toBeNull();
      expect(result.http?.status).toBe(status);
      expect(result.http?.body).toBeNull();
      expect(getHeader(result.http!.headers, 'x-trace-id')).toBe(`trace-${status}`);
      expect(result.outcome.kind).toBe('error');
      if (result.outcome.kind !== 'error') throw new Error('expected error outcome');
      expect(result.outcome.error.source).toBe('upstream');
      expect(result.outcome.error.status).toBe(status === 200 ? 502 : status);

      host.discard(call);
      host.close();
      await settle();
      expect(errors).toEqual([]);
    }
  });

  it('caps 2xx non-SSE snippet on stream-only ops, discards remaining non-closing body, and returns 502 error outcome', async () => {
    const cancelSpy = vi.fn();
    let reads = 0;
    const hugeNonClosingBody = new ReadableStream<Uint8Array>({
      pull(controller) {
        reads += 1;
        if (reads === 1) {
          controller.enqueue(textEncoder.encode(`{"error": "${'x'.repeat(6000)}"}`));
          return;
        }
        return new Promise<void>(() => {});
      },
      cancel(reason) {
        cancelSpy(reason);
      },
    });

    const entry = asEntry(composeUpstreamPipeline({
      name: 'test:non-sse-cap',
      op: 'openaiChatCompletions',
      prepare: ({ payload }) => ({
        ok: true,
        value: {
          url: 'https://api.example.test/v1/chat/completions',
          headers: [],
          body: encodeJsonBody(payload),
        },
      }),
    }));

    const { host, errors, settle } = createTestHostScope();
    const call = host.run(
      entry,
      makeEntryFacts({ model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }] }),
      {
        services: makeServices(async () => new Response(hugeNonClosingBody, {
          status: 200,
          headers: { 'content-type': 'application/json', 'x-upstream': 'broken' },
        })),
      },
    );

    const result = await call;
    expect(result.http).not.toBeNull();
    expect(result.http?.status).toBe(200);
    expect(result.http?.body).toBeNull();
    expect(getHeader(result.http!.headers, 'x-upstream')).toBe('broken');
    expect(result.outcome.kind).toBe('error');
    if (result.outcome.kind !== 'error') throw new Error('expected error outcome');
    expect(result.outcome.error.source).toBe('upstream');
    expect(result.outcome.error.status).toBe(502);
    expect(typeof result.outcome.error.body).toBe('string');
    expect(result.outcome.error.body as string).toContain('content-type "application/json"');
    expect(result.outcome.error.body as string).toContain('...[truncated]');

    const reason = new Error('host cleanup');
    host.abort(call, reason).discard();
    host.close();
    await settle();
    expect(cancelSpy).toHaveBeenCalledWith(reason);
    expect(hugeNonClosingBody.locked).toBe(false);
    expect(errors).toEqual([]);
  });

  it('returns 502 error outcome when a 2xx text/event-stream response has a null body', async () => {
    const entry = asEntry(composeUpstreamPipeline({
      name: 'test:sse-null-body',
      op: 'openaiChatCompletions',
      prepare: ({ payload }) => ({
        ok: true,
        value: {
          url: 'https://api.example.test/v1/chat/completions',
          headers: [],
          body: encodeJsonBody(payload),
        },
      }),
    }));

    const { host, errors, settle } = createTestHostScope();
    const call = host.run(
      entry,
      makeEntryFacts({ model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }] }),
      {
        services: makeServices(async () => new Response(null, {
          status: 200,
          headers: { 'content-type': 'text/event-stream', 'x-empty-stream': '1' },
        })),
      },
    );

    const result = await call;
    expect(result.http).not.toBeNull();
    expect(result.http?.status).toBe(200);
    expect(result.http?.body).toBeNull();
    expect(getHeader(result.http!.headers, 'x-empty-stream')).toBe('1');
    expect(result.outcome).toEqual({
      kind: 'error',
      error: {
        body: 'Upstream returned a streaming response with no body.',
        source: 'upstream',
        status: 502,
      },
    });

    host.discard(call);
    host.close();
    await settle();
    expect(errors).toEqual([]);
  });

  it('preserves non-2xx JSON objects, JSON arrays, non-JSON text, and status/headers', async () => {
    const entry = asEntry(composeUpstreamPipeline({
      name: 'test:non-2xx-errors',
      op: 'openaiEmbeddings',
      prepare: ({ payload }) => ({
        ok: true,
        value: {
          url: 'https://api.example.test/v1/embeddings',
          headers: [],
          body: encodeJsonBody(payload),
        },
      }),
    }));

    const cases = [
      {
        label: 'json-object-standard-numbers',
        status: 429,
        rawBody: '{"error":{"message":"rate limited","code":429.0}}',
        contentType: 'application/json',
        assertBody: (body: JsonObject | readonly unknown[] | string) => {
          expect(typeof body).toBe('object');
          const obj = body as { error: { message: string; code: unknown } };
          expect(obj.error.message).toBe('rate limited');
          expect(isRawNumber(obj.error.code)).toBe(false);
          expect(obj.error.code).toBe(429);
        },
      },
      {
        label: 'non-json-html',
        status: 502,
        rawBody: '<html>Bad Gateway</html>',
        contentType: 'text/html',
        assertBody: (body: JsonObject | readonly unknown[] | string) => {
          expect(body).toBe('<html>Bad Gateway</html>');
        },
      },
      {
        label: 'json-array-error',
        status: 422,
        rawBody: '[{"loc":["body","model"],"msg":"field required"}]',
        contentType: 'application/json',
        assertBody: (body: JsonObject | readonly unknown[] | string) => {
          expect(body).toEqual([{ loc: ['body', 'model'], msg: 'field required' }]);
        },
      },
      {
        label: 'empty-null-body',
        status: 500,
        rawBody: null,
        contentType: 'text/plain',
        assertBody: (body: JsonObject | readonly unknown[] | string) => {
          expect(body).toBe('');
        },
      },
    ] as const;

    for (const testCase of cases) {
      const { host, errors, settle } = createTestHostScope();
      const call = host.run(
        entry,
        makeEntryFacts({ model: 'embed-1', input: 'hi' }),
        {
          services: makeServices(async () => new Response(testCase.rawBody, {
            status: testCase.status,
            headers: { 'content-type': testCase.contentType, 'retry-after': '12' },
          })),
        },
      );

      const result = await call;
      expect(result.http?.status, testCase.label).toBe(testCase.status);
      expect(result.http?.body, testCase.label).toBeNull();
      expect(result.outcome.kind, testCase.label).toBe('error');
      if (result.outcome.kind !== 'error') throw new Error('expected error outcome');
      expect(result.outcome.error.source, testCase.label).toBe('upstream');
      expect(result.outcome.error.status, testCase.label).toBe(testCase.status);
      expect(getHeader(result.outcome.error.headers!, 'retry-after'), testCase.label).toBe('12');
      testCase.assertBody(result.outcome.error.body);

      host.discard(call);
      host.close();
      await settle();
      expect(errors, testCase.label).toEqual([]);
    }
  });

  it('completes cleanly at protocol marker on a non-closing transport stream and drains remainder via cursor.discard()', async () => {
    const cancelSpy = vi.fn();
    let reads = 0;
    const nonClosingSse = new ReadableStream<Uint8Array>({
      pull(controller) {
        reads += 1;
        if (reads === 1) {
          controller.enqueue(textEncoder.encode(
            'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"gpt-5","choices":[{"index":0,"delta":{"role":"assistant","content":"hello"}}]}\n\n'
            + 'data: [DONE]\n\n',
          ));
          return;
        }
        return new Promise<void>(() => {});
      },
      cancel(reason) {
        cancelSpy(reason);
      },
    });

    const entry = asEntry(composeUpstreamPipeline({
      name: 'test:early-protocol-done',
      op: 'openaiChatCompletions',
      prepare: ({ payload }) => ({
        ok: true,
        value: {
          url: 'https://api.example.test/v1/chat/completions',
          headers: [],
          body: encodeJsonBody(payload),
        },
      }),
    }));

    const { host, errors, settle } = createTestHostScope();
    const call = host.run(
      entry,
      makeEntryFacts({ model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }] }),
      {
        services: makeServices(async () => new Response(nonClosingSse, {
          status: 200,
          headers: { 'content-type': 'text/event-stream; charset=utf-8' },
        })),
      },
    );

    const result = await call;
    expect(result.http?.status).toBe(200);
    expect(result.http?.body).toBeNull();
    expect(result.outcome.kind).toBe('stream');
    if (result.outcome.kind !== 'stream') throw new Error('expected stream outcome');

    const collected = await collectManagedStream(host, result.outcome.stream);
    expect(collected.ok).toBe(true);
    expect(collected.items).toHaveLength(1);
    expect(collected.items[0]?.id).toBe('c1');

    const reason = new Error('done reading protocol stream');
    host.abort(call, reason).discard();
    host.close();
    await settle();

    expect(cancelSpy).toHaveBeenCalledWith(reason);
    expect(nonClosingSse.locked).toBe(false);
    expect(errors).toEqual([]);
  });

  it('yields protocol wire Err on an Ok SSE chunk before discarding the remaining open transport body', async () => {
    const cancelSpy = vi.fn();
    let reads = 0;
    const openErrorSse = new ReadableStream<Uint8Array>({
      pull(controller) {
        reads += 1;
        if (reads === 1) {
          controller.enqueue(textEncoder.encode(
            'event: error\n'
            + 'data: {"type":"error","error":{"type":"overloaded_error","message":"busy"}}\n\n',
          ));
          return;
        }
        return new Promise<void>(() => {});
      },
      cancel(reason) {
        cancelSpy(reason);
      },
    });

    const entry = asEntry(composeUpstreamPipeline({
      name: 'test:wire-err-order',
      op: 'anthropicMessages',
      prepare: ({ payload }) => ({
        ok: true,
        value: {
          url: 'https://api.example.test/v1/messages',
          headers: [],
          body: encodeJsonBody(payload.body),
        },
      }),
    }));

    const { host, errors, settle } = createTestHostScope();
    const call = host.run(
      entry,
      makeEntryFacts({
        body: { model: 'claude-4', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
        anthropicBeta: [],
      }),
      {
        services: makeServices(async () => new Response(openErrorSse, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })),
      },
    );

    const result = await call;
    expect(result.outcome.kind).toBe('stream');
    if (result.outcome.kind !== 'stream') throw new Error('expected stream outcome');

    const cursor = host.read(result.outcome.stream);
    const first = await cursor.next();
    expect(first.done).toBe(false);
    expect(first.value?.ok).toBe(false);
    if (first.done || first.value.ok) throw new Error('expected wire protocol Err');
    expect(first.value.error.kind).toBe('protocol');
    if (first.value.error.kind === 'protocol') {
      expect(first.value.error.event).toEqual({
        type: 'error',
        error: { type: 'overloaded_error', message: 'busy' },
      });
    }
    expect(cancelSpy).not.toHaveBeenCalled();

    const end = await cursor.next();
    expect(end.done).toBe(true);

    const reason = new Error('finish wire err teardown');
    host.abort(call, reason).discard();
    host.close();
    await settle();

    expect(cancelSpy).toHaveBeenCalledWith(reason);
    expect(openErrorSse.locked).toBe(false);
    expect(errors).toEqual([]);
  });

  it('propagates mid-stream transport errors as terminal Err items preserving cause without panicking', async () => {
    const resetCause = new Error('ECONNRESET mid-sse');
    let reads = 0;
    const flakySse = new ReadableStream<Uint8Array>({
      pull(controller) {
        reads += 1;
        if (reads === 1) {
          controller.enqueue(textEncoder.encode(
            'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"gpt-5","choices":[{"index":0,"delta":{"content":"part"}}]}\n\n',
          ));
          return;
        }
        controller.error(resetCause);
      },
    });

    const space = upstreamOperationFacts<'openaiChatCompletions'>();
    const entry = asEntry(space.compose('test:mid-stream-transport-err', {
      entry: upstreamEntrySlots<'openaiChatCompletions'>(),
      exit: {
        http: required<HttpResponseFact | null>(),
        outcome: upstreamExitSlots<'openaiChatCompletions'>().outcome,
      },
      stages: [
        space.defineStage({
          name: 'dial-only',
          through: {
            request: {
              needs: upstreamEntrySlots<'openaiChatCompletions'>(),
              provides: {
                'http.url': required<string>(),
                'http.method': required<string>(),
                'http.body': required<Uint8Array | null>(),
              },
              consumes: ['payload'],
            },
          },
          execute: async (facts, scope) => {
            const { payload, ...rest } = facts;
            return await scope.next({
              ...rest,
              'http.url': 'https://api.example.test/v1/chat/completions',
              'http.method': 'POST',
              'http.body': encodeJsonBody(payload),
            });
          },
        }),
        createParseResponseStage<'openaiChatCompletions'>(defaultParseResponseConfig('openaiChatCompletions')),
      ],
      ending: httpTerminal,
    }));

    const { host, errors, settle } = createTestHostScope();
    const call = host.run(
      entry,
      makeEntryFacts({ model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }] }),
      {
        services: makeServices(async () => new Response(flakySse, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })),
      },
    );

    const result = await call;
    expect(result.outcome.kind).toBe('stream');
    if (result.outcome.kind !== 'stream') throw new Error('expected stream');

    const collected = await collectManagedStream(host, result.outcome.stream);
    expect(collected.ok).toBe(false);
    expect(collected.items).toHaveLength(1);
    if (collected.ok) throw new Error('expected transport Err');
    expect(collected.error).toEqual({
      kind: 'transport',
      cause: resetCause,
      message: 'ECONNRESET mid-sse',
    });

    host.discard(call);
    host.close();
    await settle();
    expect(flakySse.locked).toBe(false);
    expect(errors).toEqual([]);
  });

  it('propagates unexpected decoder throws as stream panic while cleanly discarding the inner HTTP body stream', async () => {
    const cancelSpy = vi.fn();
    let reads = 0;
    const openSse = new ReadableStream<Uint8Array>({
      pull(controller) {
        reads += 1;
        if (reads === 1) {
          controller.enqueue(textEncoder.encode('data: {"ok":true}\n\n'));
          return;
        }
        return new Promise<void>(() => {});
      },
      cancel(reason) {
        cancelSpy(reason);
      },
    });

    const decoderBug = new Error('unexpected decoder bug');
    const entry = asEntry(composeUpstreamPipeline({
      name: 'test:decoder-panic',
      op: 'openaiChatCompletions',
      prepare: ({ payload }) => ({
        ok: true,
        value: {
          url: 'https://api.example.test/v1/chat/completions',
          headers: [],
          body: encodeJsonBody(payload),
        },
      }),
      parse: {
        async *decodeStream(body) {
          for await (const frame of body) {
            void frame;
            throw decoderBug;
          }
        },
      },
    }));

    const { host, errors, settle } = createTestHostScope();
    const call = host.run(
      entry,
      makeEntryFacts({ model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }] }),
      {
        services: makeServices(async () => new Response(openSse, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })),
      },
    );

    const result = await call;
    expect(result.outcome.kind).toBe('stream');
    if (result.outcome.kind !== 'stream') throw new Error('expected stream');

    const cursor = host.read(result.outcome.stream);
    await expect(cursor.next()).rejects.toBe(decoderBug);

    const teardownReason = new Error('decoder panicked');
    host.abort(call, teardownReason).discard();
    host.close();
    await settle();
    expect(cancelSpy).toHaveBeenCalledWith(teardownReason);
    expect(openSse.locked).toBe(false);
    expect(errors).toEqual([]);
  });

  it('enforces exact byte-limit boundaries on body and error-body reads via parseResponse including zero limits', async () => {
    const runParse = async (
      status: number,
      chunks: readonly Uint8Array[] | null,
      limits: { readonly maxBodyBytes?: number; readonly maxErrorBytes?: number },
    ) => {
      const stream = chunks === null
        ? null
        : new ReadableStream<Uint8Array>({
            start(controller) {
              for (const chunk of chunks) controller.enqueue(chunk);
              controller.close();
            },
          });
      const space = upstreamOperationFacts<'openaiAudioTranscriptions'>();
      const entry = asEntry(space.compose(`test:exact-limit-${status}-${limits.maxBodyBytes ?? limits.maxErrorBytes ?? 'default'}`, {
        entry: upstreamEntrySlots<'openaiAudioTranscriptions'>(),
        exit: {
          http: required<HttpResponseFact | null>(),
          outcome: upstreamExitSlots<'openaiAudioTranscriptions'>().outcome,
        },
        stages: [
          space.defineStage({
            name: 'dial-and-parse',
            through: {
              request: {
                needs: upstreamEntrySlots<'openaiAudioTranscriptions'>(),
                provides: {
                  'http.url': required<string>(),
                  'http.method': required<string>(),
                  'http.body': required<Uint8Array | null>(),
                },
                consumes: ['payload'],
              },
              response: {
                needs: { 'http.result': required<HttpTransportResult>() },
                provides: {
                  http: required<HttpResponseFact | null>(),
                  outcome: upstreamExitSlots<'openaiAudioTranscriptions'>().outcome,
                },
                consumes: ['http.result'],
              },
            },
            execute: async (facts, scope) => {
              const { payload: _, ...forward } = facts;
              const { 'http.result': httpResult, ...rest } = await scope.next({
                ...forward,
                'http.url': 'https://api.example.test/v1/audio/transcriptions',
                'http.method': 'POST',
                'http.body': null,
              });
              const parsed = await parseResponse<'openaiAudioTranscriptions'>(httpResult, scope, {
                ...defaultParseResponseConfig('openaiAudioTranscriptions'),
                ...limits,
              });
              return { ...rest, http: parsed.http, outcome: parsed.outcome };
            },
          }),
        ],
        ending: httpTerminal,
      }));

      const { host, errors, settle } = createTestHostScope();
      const call = host.run(
        entry,
        makeEntryFacts({ entries: [] }),
        { services: makeServices(async () => new Response(stream, { status })) },
      );
      const result = await call;
      host.discard(call);
      host.close();
      await settle();
      expect(errors).toEqual([]);
      if (stream !== null) expect(stream.locked).toBe(false);
      return result;
    };

    const exact = await runParse(200, [new Uint8Array([1, 2]), new Uint8Array([3, 4])], { maxBodyBytes: 4 });
    expect(exact.outcome).toEqual({ kind: 'result', value: new Uint8Array([1, 2, 3, 4]) });

    const over = await runParse(200, [new Uint8Array([1, 2]), new Uint8Array([3, 4, 5])], { maxBodyBytes: 4 });
    expect(over.outcome).toEqual({
      kind: 'error',
      error: { body: 'Upstream response body exceeded 4 bytes', source: 'upstream', status: 502 },
    });

    const zeroNull = await runParse(200, null, { maxBodyBytes: 0 });
    expect(zeroNull.outcome).toEqual({ kind: 'result', value: new Uint8Array(0) });

    const zeroEmptyStream = await runParse(200, [new Uint8Array(0)], { maxBodyBytes: 0 });
    expect(zeroEmptyStream.outcome).toEqual({ kind: 'result', value: new Uint8Array(0) });

    const zeroOneByte = await runParse(200, [new Uint8Array([9])], { maxBodyBytes: 0 });
    expect(zeroOneByte.outcome).toEqual({
      kind: 'error',
      error: { body: 'Upstream response body exceeded 0 bytes', source: 'upstream', status: 502 },
    });

    const errorExact = await runParse(400, [textEncoder.encode('ab'), textEncoder.encode('cd')], { maxErrorBytes: 4 });
    expect(errorExact.outcome.kind).toBe('error');
    if (errorExact.outcome.kind === 'error') {
      expect(errorExact.outcome.error.status).toBe(400);
      expect(errorExact.outcome.error.body).toBe('abcd');
    }

    const errorOver = await runParse(400, [textEncoder.encode('ab'), textEncoder.encode('cde')], { maxErrorBytes: 4 });
    expect(errorOver.outcome.kind).toBe('error');
    if (errorOver.outcome.kind === 'error') {
      expect(errorOver.outcome.error.status).toBe(400);
      expect(errorOver.outcome.error.body).toBe('Upstream error response body exceeded 4 bytes');
    }
  });

  it('derives expectedChoices from payload.n for openaiChatCompletions and supports dual-mode / raw-bytes operations', async () => {
    const chatEntry = asEntry(composeUpstreamPipeline({
      name: 'test:chat-expected-choices',
      op: 'openaiChatCompletions',
      prepare: ({ payload }) => ({
        ok: true,
        value: {
          url: 'https://api.example.test/v1/chat/completions',
          headers: [],
          body: encodeJsonBody(payload),
        },
      }),
    }));

    const chunk0 = JSON.stringify({
      id: 'chatcmpl_n2',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'gpt-5',
      choices: [{ index: 0, delta: { content: 'first' }, finish_reason: 'stop' }],
    });
    const chunk1 = JSON.stringify({
      id: 'chatcmpl_n2',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'gpt-5',
      choices: [{ index: 1, delta: { content: 'second' }, finish_reason: 'stop' }],
    });

    // EOF without [DONE] when n: 2 and only 1 choice finished fails with ProtocolDecodeError.
    {
      const { host, errors, settle } = createTestHostScope();
      const call = host.run(
        chatEntry,
        makeEntryFacts({ model: 'gpt-5', n: 2, messages: [{ role: 'user', content: 'hi' }] }),
        {
          services: makeServices(async () => new Response(`data: ${chunk0}\n\n`, {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          })),
        },
      );
      const result = await call;
      expect(result.outcome.kind).toBe('stream');
      if (result.outcome.kind !== 'stream') throw new Error('expected stream');
      const collected = await collectManagedStream(host, result.outcome.stream);
      expect(collected.ok).toBe(false);
      expect(collected.items).toHaveLength(1);
      if (!collected.ok) {
        expect(collected.error.kind).toBe('protocol');
        expect((collected.error.cause as Error).message).toBe(
          'OpenAI Chat Completions stream ended before all choices finished.',
        );
      }
      host.discard(call);
      host.close();
      await settle();
      expect(errors).toEqual([]);
    }

    // [DONE] with n: 2 succeeds even with 1 choice, and EOF without [DONE] succeeds when both finish.
    for (const sseBody of [
      `data: ${chunk0}\n\ndata: [DONE]\n\n`,
      `data: ${chunk0}\n\ndata: ${chunk1}\n\n`,
    ]) {
      const { host, errors, settle } = createTestHostScope();
      const call = host.run(
        chatEntry,
        makeEntryFacts({ model: 'gpt-5', n: 2, messages: [{ role: 'user', content: 'hi' }] }),
        {
          services: makeServices(async () => new Response(sseBody, {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          })),
        },
      );
      const result = await call;
      expect(result.outcome.kind).toBe('stream');
      if (result.outcome.kind !== 'stream') throw new Error('expected stream');
      const collected = await collectManagedStream(host, result.outcome.stream);
      expect(collected.ok).toBe(true);
      host.discard(call);
      host.close();
      await settle();
      expect(errors).toEqual([]);
    }

    // OpenAI Completions dual-mode (SSE stream + scalar JSON)
    const completionsEntry = asEntry(composeUpstreamPipeline({
      name: 'test:completions',
      op: 'openaiCompletions',
      prepare: ({ payload }) => ({
        ok: true,
        value: { url: 'https://api.example.test/v1/completions', headers: [], body: encodeJsonBody(payload) },
      }),
    }));
    {
      const { host, errors, settle } = createTestHostScope();
      const call = host.run(
        completionsEntry,
        makeEntryFacts({ model: 'davinci', prompt: 'hi', stream: true }),
        {
          services: makeServices(async () => new Response(
            sseStream([
              'data: {"id":"cmpl-1","object":"text_completion","created":1,"model":"davinci","choices":[{"index":0,"text":"ok"}]}\n\n',
              'data: [DONE]\n\n',
            ]),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          )),
        },
      );
      const result = await call;
      expect(result.outcome.kind).toBe('stream');
      if (result.outcome.kind !== 'stream') throw new Error('expected stream');
      const collected = await collectManagedStream(host, result.outcome.stream);
      expect(collected.ok).toBe(true);
      expect(collected.items[0]?.id).toBe('cmpl-1');
      host.discard(call);
      host.close();
      await settle();
      expect(errors).toEqual([]);
    }

    // Rerank returns raw Uint8Array bytes verbatim; Alpha Search returns JsonObject.
    const rerankEntry = asEntry(composeUpstreamPipeline({
      name: 'test:rerank',
      op: 'rerank',
      prepare: () => ({
        ok: true,
        value: { url: 'https://api.example.test/v1/rerank', headers: [], body: null },
      }),
    }));
    const rawRerank = '{"results":[{"index":0,"relevance_score":1.0}]}';
    {
      const { host, errors, settle } = createTestHostScope();
      const call = host.run(
        rerankEntry,
        makeEntryFacts({ sourceProtocol: 'cohere-v2', raw: {}, query: 'q', documents: ['d'] }),
        { services: makeServices(async () => new Response(rawRerank, { status: 200 })) },
      );
      const result = await call;
      expect(result.outcome.kind).toBe('result');
      if (result.outcome.kind !== 'result') throw new Error('expected raw bytes');
      expect(new TextDecoder().decode(result.outcome.value)).toBe(rawRerank);
      host.discard(call);
      host.close();
      await settle();
      expect(errors).toEqual([]);
    }

    const alphaEntry = asEntry(composeUpstreamPipeline({
      name: 'test:alpha-search',
      op: 'alphaSearch',
      prepare: ({ payload }) => ({
        ok: true,
        value: { url: 'https://api.example.test/v1/alpha/search', headers: [], body: encodeJsonBody(payload) },
      }),
    }));
    {
      const { host, errors, settle } = createTestHostScope();
      const call = host.run(
        alphaEntry,
        makeEntryFacts({ commands: { search_query: [{ q: 'Floway' }] } }),
        {
          services: makeServices(async () => Response.json({ encrypted_output: null, output: 'search output' })),
        },
      );
      const result = await call;
      expect(result.outcome).toEqual({
        kind: 'result',
        value: { encrypted_output: null, output: 'search output' },
      });
      host.discard(call);
      host.close();
      await settle();
      expect(errors).toEqual([]);
    }
  });
});

describe('createHeaderFilterStage, createUpstreamDialStage, and canary handoff contracts', () => {
  it('filters headers case-insensitively with stateless regexps while preserving Secrets and multiplicity', async () => {
    let seenHeaders: HttpHeaders | undefined;
    const entry = asEntry(composeUpstreamPipeline({
      name: 'test:header-filter',
      op: 'openaiEmbeddings',
      allowlist: ['X-Request-Id', /^x-custom-/gi, /^X-Mixed-/, /^x-sticky-/y],
      prepare: ({ 'http.headers': headers, payload }) => {
        seenHeaders = headers;
        return {
          ok: true,
          value: {
            url: 'https://api.example.test/v1/embeddings',
            headers: [...headers, ['authorization', secret('sk-live')]],
            body: encodeJsonBody(payload),
          },
        };
      },
    }));

    const secretTag = secret('opaque-tag');
    const inbound: HttpHeaders = [
      ['x-request-id', 'req-1'],
      ['X-Custom-A', 'one'],
      ['x-custom-b', secretTag],
      ['X-Custom-A', 'two'],
      ['x-mixed-case', 'mixed-ok'],
      ['X-Sticky-Flag', 'sticky-ok'],
      ['x-drop-me', 'nope'],
    ];

    for (let attempt = 0; attempt < 2; attempt += 1) {
      let sentHeaders: HeadersInit | undefined;
      const { host, errors, settle } = createTestHostScope();
      const call = host.run(
        entry,
        makeEntryFacts({ model: 'embed', input: 'hi' }, { headers: inbound }),
        {
          services: makeServices(async (_url, init) => {
            sentHeaders = init.headers;
            return Response.json({ data: [] });
          }),
        },
      );
      const result = await call;
      expect(result.outcome.kind).toBe('result');
      expect(seenHeaders).toEqual([
        ['x-request-id', 'req-1'],
        ['X-Custom-A', 'one'],
        ['x-custom-b', secretTag],
        ['X-Custom-A', 'two'],
        ['x-mixed-case', 'mixed-ok'],
        ['X-Sticky-Flag', 'sticky-ok'],
      ]);
      expect(sentHeaders).toEqual([
        ['x-request-id', 'req-1'],
        ['X-Custom-A', 'one'],
        ['x-custom-b', 'opaque-tag'],
        ['X-Custom-A', 'two'],
        ['x-mixed-case', 'mixed-ok'],
        ['X-Sticky-Flag', 'sticky-ok'],
        ['authorization', 'sk-live'],
      ]);
      host.discard(call);
      host.close();
      await settle();
      expect(errors).toEqual([]);
    }
  });

  it('short-circuits pre-dial local errors without dialing and emits usageModelKey only on remapped success', async () => {
    const fetcher = vi.fn<Fetcher>(async () => Response.json({ data: [] }));
    const entry = asEntry(composeUpstreamPipeline({
      name: 'test:dial-rules',
      op: 'openaiEmbeddings',
      prepare: ({ model, payload }) => {
        if (model.id === 'reject-local') {
          return {
            ok: false,
            error: { body: 'Unsupported configuration', source: 'local', status: 400 },
          };
        }
        return {
          ok: true,
          value: {
            url: 'https://api.example.test/v1/embeddings',
            headers: [],
            body: encodeJsonBody(payload),
            usageModelKey: model.id === 'remapped' ? 'deployed-model-v2' : model.upstreamModelId,
          },
        };
      },
    }));

    // 1. Pre-dial local error: http: null, fetcher not called, usageModelKey omitted.
    {
      const { host, errors, settle } = createTestHostScope();
      const call = host.run(
        entry,
        makeEntryFacts(
          { model: 'reject-local', input: 'x' },
          { model: stubUpstreamModel({ id: 'reject-local', upstreamModelId: 'reject-local' }) },
        ),
        { services: makeServices(fetcher) },
      );
      const result = await call;
      expect(fetcher).not.toHaveBeenCalled();
      expect(result.http).toBeNull();
      expect(result.outcome).toEqual({
        kind: 'error',
        error: { body: 'Unsupported configuration', source: 'local', status: 400 },
      });
      expect(Object.hasOwn(result, 'usageModelKey')).toBe(false);
      host.discard(call);
      host.close();
      await settle();
      expect(errors).toEqual([]);
    }

    // 2. Remapped success emits usageModelKey.
    {
      const { host, errors, settle } = createTestHostScope();
      const call = host.run(
        entry,
        makeEntryFacts(
          { model: 'remapped', input: 'x' },
          { model: stubUpstreamModel({ id: 'remapped', upstreamModelId: 'base-model' }) },
        ),
        { services: makeServices(fetcher) },
      );
      const result = await call;
      expect(result.outcome.kind).toBe('result');
      expect(result.usageModelKey).toBe('deployed-model-v2');
      host.discard(call);
      host.close();
      await settle();
      expect(errors).toEqual([]);
    }

    // 3. Same model key as upstreamModelId omits usageModelKey.
    {
      const { host, errors, settle } = createTestHostScope();
      const call = host.run(
        entry,
        makeEntryFacts(
          { model: 'same', input: 'x' },
          { model: stubUpstreamModel({ id: 'same', upstreamModelId: 'same' }) },
        ),
        { services: makeServices(fetcher) },
      );
      const result = await call;
      expect(result.outcome.kind).toBe('result');
      expect(Object.hasOwn(result, 'usageModelKey')).toBe(false);
      host.discard(call);
      host.close();
      await settle();
      expect(errors).toEqual([]);
    }

    // 4. Remapped model that receives upstream 500 error omits usageModelKey.
    {
      const { host, errors, settle } = createTestHostScope();
      const call = host.run(
        entry,
        makeEntryFacts(
          { model: 'remapped', input: 'x' },
          { model: stubUpstreamModel({ id: 'remapped', upstreamModelId: 'base-model' }) },
        ),
        { services: makeServices(async () => new Response('upstream boom', { status: 500 })) },
      );
      const result = await call;
      expect(result.outcome.kind).toBe('error');
      expect(Object.hasOwn(result, 'usageModelKey')).toBe(false);
      host.discard(call);
      host.close();
      await settle();
      expect(errors).toEqual([]);
    }
  });

  it('preserves undeclared canary keys across header filter, dial, and parseResponse handoffs', async () => {
    const canarySpace = withCanarySpace(upstreamOperationFacts<'openaiChatCompletions'>());
    const canaryTerminal = canarySpace.defineStage({
      name: 'canary-http-terminal',
      request: {
        needs: {
          upstream: required<UpstreamSnapshot>(),
          'http.url': required<string>(),
          'http.method': required<string>(),
          'http.headers': required<HttpHeaders>(),
          'http.body': required<Uint8Array | null>(),
        },
      },
      return: {
        provides: withCanaryExit({
          'http.result': required<HttpTransportResult>(),
        }),
      },
      execute: async () => {
        const httpResult: HttpTransportResult = {
          ok: false,
          error: { kind: 'transport', cause: new Error('offline'), message: 'offline' },
        };
        return withCanaryResponse({ 'http.result': httpResult }, 'sentinel-canary');
      },
    });

    const dialEntry = asEntry(canarySpace.compose('canary:dial', {
      entry: upstreamEntrySlots<'openaiChatCompletions'>(),
      exit: withCanaryExit(upstreamExitSlots<'openaiChatCompletions'>()),
      stages: [
        createHeaderFilterStage(['x-keep']),
        createUpstreamDialStage<'openaiChatCompletions'>({
          prepare: ({ payload }) => ({
            ok: true,
            value: { url: 'https://api.example.test/v1/chat/completions', headers: [], body: encodeJsonBody(payload) },
          }),
          parse: defaultParseResponseConfig('openaiChatCompletions'),
        }),
      ],
      ending: canaryTerminal,
    }));

    const requestPrep = canarySpace.defineStage({
      name: 'prep-only',
      through: {
        request: {
          needs: upstreamEntrySlots<'openaiChatCompletions'>(),
          provides: {
            'http.url': required<string>(),
            'http.method': required<string>(),
            'http.body': required<Uint8Array | null>(),
          },
          consumes: ['payload'],
        },
      },
      execute: async (facts, scope) => {
        const { payload, ...rest } = facts;
        return await scope.next({
          ...rest,
          'http.url': 'https://api.example.test/v1/chat/completions',
          'http.method': 'POST',
          'http.body': encodeJsonBody(payload),
        });
      },
    });

    const parseResponseEntry = asEntry(canarySpace.compose('canary:parse-response', {
      entry: upstreamEntrySlots<'openaiChatCompletions'>(),
      exit: withCanaryExit({
        http: required<HttpResponseFact | null>(),
        outcome: upstreamExitSlots<'openaiChatCompletions'>().outcome,
      }),
      stages: [
        requestPrep,
        createParseResponseStage<'openaiChatCompletions'>(defaultParseResponseConfig('openaiChatCompletions')),
      ],
      ending: canaryTerminal,
    }));

    const verifyCanary = async <
      O extends {
        readonly http: HttpResponseFact | null;
        readonly outcome: { readonly kind: string };
        readonly [PIPELINE_CANARY_KEY]?: unknown;
      },
    >(
      entry: Entry<
        UpstreamRequestEntry<'openaiChatCompletions'>,
        O,
        UpstreamServices
      >,
    ): Promise<void> => {
      const { host, errors, settle } = createTestHostScope();
      const call = host.run(
        entry,
        makeEntryFacts({ model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }] }),
        { services: stubUpstreamServices() },
      );
      const result = await call;
      expect(result[PIPELINE_CANARY_KEY]).toBe('sentinel-canary');
      expect(result.http).toBeNull();
      expect(result.outcome.kind).toBe('error');
      host.discard(call);
      host.close();
      await settle();
      expect(errors).toEqual([]);
    };

    await verifyCanary(dialEntry);
    await verifyCanary(parseResponseEntry);
  });
});

describe('explicit repo injection and UpstreamSnapshot projection', () => {
  it('routes recordUpstreamMetric, recordUpstreamMetrics, and runScheduledUsageRefresh through explicit repo', async () => {
    const recorded: unknown[] = [];
    const repo: UpstreamRuntimeRepo = stubUpstreamRuntimeRepo({
      recordUpstreamMetric: async (upstreamId, name, labels, value, timestamp) => {
        recorded.push({ upstreamId, name, labels, value, timestamp });
      },
    });

    await recordUpstreamMetric(repo, 'up-1', 'quota_pct', { z: '2', a: '1' }, 42, 1000);
    await recordUpstreamMetrics(repo, 'up-1', [{ name: 'credits', labels: {}, value: 10 }], 2000);

    expect(recorded).toEqual([
      { upstreamId: 'up-1', name: 'quota_pct', labels: { a: '1', z: '2' }, value: 42, timestamp: 1000 },
      { upstreamId: 'up-1', name: 'credits', labels: {}, value: 10, timestamp: 2000 },
    ]);

    const record: UpstreamRecord = {
      id: 'up-1',
      kind: 'custom',
      name: 'Primary',
      enabled: true,
      usageRefreshIntervalMinutes: 5,
      sortOrder: 0,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
      config: { baseUrl: 'https://example.test' },
      state: { secretToken: 'must-not-appear-in-snapshot' },
      flagOverrides: { 'strip-prompt-cache-key': true },
      disabledPublicModelIds: ['old-model'],
      proxyFallbackList: [{ id: 'direct_fetch' }],
      modelPrefix: null,
      hue: 120,
    };

    const snapshot = toUpstreamSnapshot(record);
    expect(snapshot).toEqual({
      id: 'up-1',
      kind: 'custom',
      name: 'Primary',
      enabled: true,
      usageRefreshIntervalMinutes: 5,
      config: { baseUrl: 'https://example.test' },
      proxyFallbackList: [{ id: 'direct_fetch' }],
    });
    expect(Object.hasOwn(snapshot, 'state')).toBe(false);

    const refresh = vi.fn(async (_rec: UpstreamRecord, _fetcher: Fetcher, passedRepo: UpstreamRuntimeRepo) => {
      expect(passedRepo).toBe(repo);
    });
    await runScheduledUsageRefresh(
      record,
      { fetcher: async () => async () => new Response('ok'), repo },
      null,
      refresh,
    );
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});
