import { expect, test, vi } from 'vitest';

import { encodeChatSse, recordChatError } from '../../../../../../src/data-plane/pipelines/chat/common/lib/chat-sse.ts';
import { clientFrame } from '../../../../../../src/data-plane/pipelines/common/lib/streaming.ts';
import type { GatewayServices } from '../../../../../../src/data-plane/pipelines/common/services.ts';
import { DumpAccumulator } from '../../../../../../src/dump/accumulator.ts';
import { initDumpBroker, initDumpStore } from '../../../../../../src/dump/registry.ts';
import { installDumpStubs } from '../../../../../dump/test-fixtures.ts';
import { buildTestApiKey, createTestGatewayServices, createTestHost, httpHead } from '../../../common/helpers.ts';
import { readBodyText } from '../helpers.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { asEntry, defineFacts, required } from '@floway-dev/pipeline';
import { sseCommentFrame, sseFrame } from '@floway-dev/protocols/common';
import { stubUpstreamModelSnapshot, stubUpstreamSnapshot } from '@floway-dev/test-utils';
import type { ProtocolStreamError } from '@floway-dev/upstream';

test('encodeChatSse discards source stream before wrapping on 204/205/304 responses', async () => {
  const space = defineFacts<object, { http: HttpResponseFact }, GatewayServices>();
  let drained = false;

  const ending = space.defineStage({
    name: 'test.chat-sse-204',
    request: { needs: {} },
    return: { provides: { http: required<HttpResponseFact>() } },
    async execute(_facts, scope) {
      const source = scope.createStream<{ text: string }, ProtocolStreamError>(async function* () {
        yield { ok: true, value: { text: 'ignored' } };
        drained = true;
      });
      return {
        http: encodeChatSse(httpHead(204), source, scope, {
          protocol: 'openaiChatCompletions',
          keepAlive: sseCommentFrame('keepalive'),
          encoder: () => ({
            event: ev => clientFrame(ev, sseFrame(JSON.stringify(ev))),
            error: () => [],
          }),
        }),
      };
    },
  });

  const entry = asEntry(space.compose('test.chat-sse-204', {
    entry: {},
    exit: { http: required<HttpResponseFact>() },
    stages: [],
    ending,
  }));

  const { host, errors, flushBackground } = createTestHost();
  const { services } = createTestGatewayServices();
  const call = host.run(entry, {}, { services });
  const { http } = await call;

  expect(http.status).toBe(204);
  expect(http.body).toBeNull();
  host.discard(call);
  host.close();
  await flushBackground();
  expect(drained).toBe(true);
  expect(errors).toEqual([]);
});

test('encodeChatSse catches mid-stream panic, yields protocol panic frame, and discards source', async () => {
  const space = defineFacts<object, { http: HttpResponseFact }, GatewayServices>();
  const boom = new Error('serializer crash');
  let sourceFinished = false;

  const ending = space.defineStage({
    name: 'test.chat-sse-panic',
    request: { needs: {} },
    return: { provides: { http: required<HttpResponseFact>() } },
    async execute(_facts, scope) {
      const source = scope.createStream<{ n: number }, ProtocolStreamError>(async function* () {
        yield { ok: true, value: { n: 1 } };
        yield { ok: true, value: { n: 2 } };
        sourceFinished = true;
      });
      return {
        http: encodeChatSse(httpHead(200), source, scope, {
          protocol: 'openaiChatCompletions',
          keepAlive: sseCommentFrame('keepalive'),
          encoder: () => ({
            event(ev) {
              if (ev.n === 1) throw boom;
              return clientFrame(ev, sseFrame(JSON.stringify(ev)));
            },
            error: () => [],
            panic: err => [clientFrame({ error: { message: (err as Error).message } }, sseFrame(JSON.stringify({ panic: (err as Error).message })))],
          }),
        }),
      };
    },
  });

  const entry = asEntry(space.compose('test.chat-sse-panic', {
    entry: {},
    exit: { http: required<HttpResponseFact>() },
    stages: [],
    ending,
  }));

  const { host, errors, flushBackground } = createTestHost();
  const { services } = createTestGatewayServices();
  const call = host.run(entry, {}, { services });
  const { http } = await call;
  const text = await readBodyText(host, http.body);

  expect(text).toContain('data: {"panic":"serializer crash"}\n\n');
  host.discard(call);
  host.close();
  await flushBackground();
  expect(sourceFinished).toBe(true);
  expect(errors).toEqual([]);
});

test('encodeChatSse emits keepalives while idle and stops immediately on abort', async () => {
  const space = defineFacts<object, { http: HttpResponseFact }, GatewayServices>();

  const ending = space.defineStage({
    name: 'test.chat-sse-keepalive',
    request: { needs: {} },
    return: { provides: { http: required<HttpResponseFact>() } },
    async execute(_facts, scope) {
      const source = scope.createStream<{ text: string }, ProtocolStreamError>(async function* (producer) {
        await new Promise<void>(resolve => {
          producer.signal.addEventListener('abort', () => resolve(), { once: true });
        });
        yield { ok: false, error: { kind: 'abort', cause: producer.signal.reason } };
      });
      return {
        http: encodeChatSse(httpHead(200), source, scope, {
          protocol: 'openaiChatCompletions',
          keepAlive: sseCommentFrame('keepalive'),
          keepAliveIntervalMs: 15,
          encoder: () => ({
            event: ev => clientFrame(ev, sseFrame(JSON.stringify(ev))),
            error: () => [],
          }),
        }),
      };
    },
  });

  const entry = asEntry(space.compose('test.chat-sse-keepalive', {
    entry: {},
    exit: { http: required<HttpResponseFact>() },
    stages: [],
    ending,
  }));

  const { controller, host, errors, flushBackground } = createTestHost();
  const { services } = createTestGatewayServices();
  const call = host.run(entry, {}, { services });
  const { http } = await call;
  expect(http.body).not.toBeNull();
  const stream = http.body as Exclude<HttpResponseFact['body'], Uint8Array | null>;

  const chunks: string[] = [];
  let sawAbort = false;
  for await (const item of host.read(stream)) {
    if (!item.ok) {
      sawAbort = item.error.kind === 'abort';
      break;
    }
    chunks.push(new TextDecoder().decode(item.value));
    if (chunks.length === 2) controller.abort(new Error('client gone'));
  }

  expect(chunks).toEqual([': keepalive\n\n', ': keepalive\n\n']);
  expect(sawAbort).toBe(true);
  host.discard(call);
  host.close();
  await flushBackground();
  expect(errors).toEqual([]);
});

test('recordChatError records signal.reason on abort without inspecting outcome.error, and records source on non-abort', () => {
  installDumpStubs(initDumpStore, initDumpBroker);
  const dump = new DumpAccumulator(
    buildTestApiKey({ dumpRetentionSeconds: 3600 }),
    { method: 'POST', path: '/v1/chat/completions', headers: [], bodyByteLength: 0, streamError: null },
    new Uint8Array(),
    Date.now(),
    () => {},
    false,
  );
  const failedSpy = vi.spyOn(dump, 'failed');
  const errorSpy = vi.spyOn(dump, 'error');

  const abortReason = new Error('downstream disconnected');
  const aborted = new AbortController();
  aborted.abort(abortReason);

  // Even if outcome.error is a plain object, aborted calls MUST pass signal.reason (never outcome.error).
  recordChatError(
    { dump },
    { kind: 'error', source: 'upstream', error: { error: { message: 'ignored' } } },
    aborted.signal,
    { upstream: stubUpstreamSnapshot({ id: 'up_1', kind: 'custom' }), model: stubUpstreamModelSnapshot({ id: 'm1', upstreamModelId: 'm1' }) },
  );
  expect(failedSpy).toHaveBeenCalledTimes(1);
  expect(failedSpy).toHaveBeenCalledWith(abortReason);
  expect(errorSpy).not.toHaveBeenCalled();

  const live = new AbortController();
  recordChatError(
    { dump },
    { kind: 'error', source: 'upstream', error: { error: { message: 'boom' } } },
    live.signal,
    { upstream: stubUpstreamSnapshot({ id: 'up_2', kind: 'custom' }), model: stubUpstreamModelSnapshot({ id: 'm2', upstreamModelId: 'm2' }) },
  );
  recordChatError(
    { dump },
    { kind: 'error', source: 'local', error: { error: { message: 'local err' } } },
    live.signal,
  );
  expect(errorSpy).toHaveBeenNthCalledWith(1, 'upstream', 'up_2');
  expect(errorSpy).toHaveBeenNthCalledWith(2, 'gateway', undefined);
});

test('encodeChatSse rethrows mid-stream panic when aborted, and catches panicked upstream source when unaborted', async () => {
  const space = defineFacts<object, { http: HttpResponseFact }, GatewayServices>();

  // 1. Mid-stream panic when aborted -> rethrows raw panic without panic frame
  const abortedBoom = new Error('panic-while-aborted');
  let panicRendererCalled = false;
  const { controller: c1, host: h1, errors: e1, flushBackground: flush1 } = createTestHost();
  const abortedEnding = space.defineStage({
    name: 'test.chat-sse-aborted-panic',
    request: { needs: {} },
    return: { provides: { http: required<HttpResponseFact>() } },
    async execute(_facts, scope) {
      const source = scope.createStream<{ n: number }, ProtocolStreamError>(async function* () {
        yield { ok: true, value: { n: 1 } };
      });
      return {
        http: encodeChatSse(httpHead(200), source, scope, {
          protocol: 'openaiChatCompletions',
          keepAlive: sseCommentFrame('keepalive'),
          encoder: () => ({
            event() {
              c1.abort(new Error('client cancelled'));
              throw abortedBoom;
            },
            error: () => [],
            panic: () => {
              panicRendererCalled = true;
              return [clientFrame({ panic: true }, sseFrame('{"panic":true}'))];
            },
          }),
        }),
      };
    },
  });
  const entry1 = asEntry(space.compose('test.chat-sse-aborted-panic', {
    entry: {},
    exit: { http: required<HttpResponseFact>() },
    stages: [],
    ending: abortedEnding,
  }));
  const { services } = createTestGatewayServices();
  const call1 = h1.run(entry1, {}, { services });
  const { http: http1 } = await call1;
  await expect(readBodyText(h1, http1.body)).rejects.toThrow('panic-while-aborted');
  expect(panicRendererCalled).toBe(false);
  h1.discard(call1);
  h1.close();
  await flush1();
  expect(e1).toEqual([]);

  // 2. Panicked upstream source stream -> caught and rendered as protocol panic frame when unaborted
  const { host: h2, errors: e2, flushBackground: flush2 } = createTestHost();
  const sourcePanicEnding = space.defineStage({
    name: 'test.chat-sse-source-panic',
    request: { needs: {} },
    return: { provides: { http: required<HttpResponseFact>() } },
    async execute(_facts, scope) {
      const source = scope.createStream<{ n: number }, ProtocolStreamError>(async function* () {
        yield { ok: true, value: { n: 1 } };
        throw new Error('upstream source crashed');
      });
      return {
        http: encodeChatSse(httpHead(200), source, scope, {
          protocol: 'openaiChatCompletions',
          keepAlive: sseCommentFrame('keepalive'),
          encoder: () => ({
            event: ev => clientFrame(ev, sseFrame(JSON.stringify(ev))),
            error: () => [],
            panic: err => [
              clientFrame(
                { error: { message: (err as Error).message } },
                sseFrame(JSON.stringify({ sourcePanic: (err as Error).message })),
              ),
            ],
          }),
        }),
      };
    },
  });
  const entry2 = asEntry(space.compose('test.chat-sse-source-panic', {
    entry: {},
    exit: { http: required<HttpResponseFact>() },
    stages: [],
    ending: sourcePanicEnding,
  }));
  const call2 = h2.run(entry2, {}, { services });
  const { http: http2 } = await call2;
  const text2 = await readBodyText(h2, http2.body);
  expect(text2).toContain('data: {"n":1}\n\n');
  expect(text2).toContain('data: {"sourcePanic":"upstream source crashed"}\n\n');
  h2.discard(call2);
  h2.close();
  await flush2();
  expect(e2).toEqual([]);
});

test('encodeChatSse handles encoder.done() error on unaborted EOF and obeys abort-first on aborted EOF', async () => {
  installDumpStubs(initDumpStore, initDumpBroker);
  const space = defineFacts<object, { http: HttpResponseFact }, GatewayServices>();

  const runCase = async (abortBeforeDone: boolean) => {
    const { controller, host, errors, flushBackground } = createTestHost();
    const dump = new DumpAccumulator(
      buildTestApiKey({ dumpRetentionSeconds: 3600 }),
      { method: 'POST', path: '/v1/chat/completions', headers: [], bodyByteLength: 0, streamError: null },
      new Uint8Array(),
      Date.now(),
      () => {},
      true,
    );
    const failedSpy = vi.spyOn(dump, 'failed');
    const abortReason = new Error('client closed during stream');
    const ending = space.defineStage({
      name: `test.chat-sse-done-error.${abortBeforeDone ? 'aborted' : 'live'}`,
      request: { needs: {} },
      return: { provides: { http: required<HttpResponseFact>() } },
      async execute(_facts, scope) {
        const source = scope.createStream<{ n: number }, ProtocolStreamError>(async function* () {
          yield { ok: true, value: { n: 1 } };
          if (abortBeforeDone) controller.abort(abortReason);
        });
        return {
          http: encodeChatSse(httpHead(200), source, scope, {
            protocol: 'openaiChatCompletions',
            keepAlive: sseCommentFrame('keepalive'),
            encoder: () => ({
              event: ev => clientFrame(ev, sseFrame(JSON.stringify(ev))),
              error: err => [clientFrame({ error: { message: String(err.cause) } }, sseFrame('{"doneErr":true}'))],
              done: () => ({ error: { kind: 'protocol', cause: new Error('premature eof') } }),
            }),
          }),
        };
      },
    });
    const entry = asEntry(space.compose(`test.chat-sse-done.${abortBeforeDone ? 'aborted' : 'live'}`, {
      entry: {},
      exit: { http: required<HttpResponseFact>() },
      stages: [],
      ending,
    }));
    const { services } = createTestGatewayServices({ dump });
    const call = host.run(entry, {}, { services });
    const { http } = await call;
    const stream = http.body as Exclude<HttpResponseFact['body'], Uint8Array | null>;

    const decoded: string[] = [];
    let abortItemCause: unknown;
    for await (const item of host.read(stream)) {
      if (!item.ok) {
        abortItemCause = item.error.cause;
        break;
      }
      decoded.push(new TextDecoder().decode(item.value));
    }

    host.discard(call);
    host.close();
    await flushBackground();
    expect(errors).toEqual([]);
    return { decoded, abortItemCause, failedSpy, abortReason };
  };

  const live = await runCase(false);
  expect(live.decoded.join('')).toContain('data: {"doneErr":true}\n\n');
  expect(live.abortItemCause).toBeUndefined();
  expect(live.failedSpy).toHaveBeenCalledTimes(1);

  const aborted = await runCase(true);
  expect(aborted.decoded.join('')).not.toContain('doneErr');
  expect(aborted.abortItemCause).toBe(aborted.abortReason);
  expect(aborted.failedSpy).not.toHaveBeenCalled();
});
