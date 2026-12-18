import { describe, expect, it } from 'vitest';

import {
  createWebSocketSessionStage,
  gatewayWebSocketSpace,
  INBOUND_WS_REQUEST,
  INBOUND_WS_RESPONSE,
  webSocketMessageText,
  wsTextMessage,
  type GatewayWebSocketServices,
} from '../../../../src/pipelines/common/index.ts';
import type { WebSocketMessage } from '@floway-dev/http';
import {
  compile,
  compose,
  createHostScope,
  createStream,
  defineSpace,
  defineTerminal,
  ok,
  required,
  type Stream,
  type StreamReader,
} from '@floway-dev/pipeline';

const dummyWsServices = {} as GatewayWebSocketServices;

describe('createWebSocketSessionStage', () => {
  it('handles concurrent control messages interrupting an active sub-pipeline while draining subsequent queued turns cleanly on EOF', async () => {
    const turnSpace = defineSpace<
      { readonly id: string },
      { readonly chunks: Stream<string> }
    >();

    let releaseFirstTurn!: () => void;
    const firstTurnAborted = new Promise<void>(resolve => { releaseFirstTurn = resolve; });

    const turnPipeline = compile(compose({
      name: 'test:ws-session-turn',
      spaces: [turnSpace],
      request: { id: required },
      response: { chunks: required },
      stages: [defineTerminal({
        name: 'test:ws-session-turn:exec',
        request: { id: required<string>() },
        response: { chunks: required<Stream<string>>() },
        execute: async (req, scope) => ({
          chunks: createStream(scope, producer => (async function* () {
            yield ok(`${req.id}:start`);
            if (req.id === 't1') {
              await new Promise<void>(resolve => {
                if (producer.signal.aborted) { resolve(); return; }
                producer.signal.addEventListener('abort', () => {
                  releaseFirstTurn();
                  resolve();
                }, { once: true });
              });
              return;
            }
            yield ok(`${req.id}:done`);
          })()),
        }),
      })],
    }));

    const sessionEntry = compile(compose({
      name: 'test:ws-session-machine',
      spaces: [gatewayWebSocketSpace],
      request: INBOUND_WS_REQUEST,
      response: INBOUND_WS_RESPONSE,
      stages: [createWebSocketSessionStage({
        name: 'test:ws-session-machine:stage',
        headers: [['x-session-header', 'ws-ok']],
        createSession: ctx => {
          let activeCancel: (() => void) | undefined;
          let queue = Promise.resolve();

          return {
            onMessage: message => {
              const text = webSocketMessageText(message);
              if (text === 'interrupt') {
                ctx.emit(wsTextMessage('interrupt:accepted'));
                activeCancel?.();
                return;
              }
              queue = queue.then(async () => {
                const call = ctx.scope.run(turnPipeline, { id: text }, {});
                let cancelled = false;
                const cancelCall = (): void => {
                  if (!cancelled) {
                    cancelled = true;
                    ctx.scope.cancel(call);
                  }
                };
                activeCancel = cancelCall;
                let reader: StreamReader<string> | null = null;
                try {
                  const res = await call;
                  reader = ctx.scope.open(res.chunks);
                  for await (const item of reader) {
                    if (item.ok) ctx.emit(wsTextMessage(item.value));
                  }
                } finally {
                  activeCancel = undefined;
                  cancelCall();
                  reader?.discard();
                }
              });
            },
            onClose: async () => {
              if (ctx.scope.signal.aborted) activeCancel?.();
              await queue;
            },
          };
        },
      })],
    }));

    let pushSecondAndClose!: () => void;
    const gate = new Promise<void>(resolve => { pushSecondAndClose = resolve; });

    const bg: Promise<unknown>[] = [];
    const host = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bg.push(p); },
    });

    const inbound = createStream(host, async function* () {
      yield ok(wsTextMessage('t1'));
      await gate;
      yield ok(wsTextMessage('interrupt'));
      await firstTurnAborted;
      yield ok(wsTextMessage('t2'));
    });

    const call = host.run(sessionEntry, {
      'inbound.http.url': 'https://gateway.test/ws',
      'inbound.http.headers': [],
      'inbound.ws.messages': inbound,
    }, dummyWsServices);
    const res = await call;
    expect(res['inbound.ws.response'].headers).toEqual([['x-session-header', 'ws-ok']]);

    const received: string[] = [];
    for await (const item of host.open(res['inbound.ws.response'].messages)) {
      if (!item.ok) continue;
      const text = webSocketMessageText(item.value);
      received.push(text);
      if (text === 't1:start') pushSecondAndClose();
    }

    host.cancel(call);
    host.close();
    await Promise.all(bg);

    expect(received).toEqual(['t1:start', 'interrupt:accepted', 't2:start', 't2:done']);
  });

  it('cancels active sub-pipeline calls and closes cleanly without leaks when the connection aborts mid-turn', async () => {
    const turnSpace = defineSpace<Record<never, never>, { readonly chunks: Stream<string> }>();
    let observedAbort = false;

    const slowTurn = compile(compose({
      name: 'test:ws-session-slow-turn',
      spaces: [turnSpace],
      request: {},
      response: { chunks: required },
      stages: [defineTerminal({
        name: 'test:ws-session-slow-turn:exec',
        response: { chunks: required<Stream<string>>() },
        execute: async (_req, scope) => ({
          chunks: createStream(scope, producer => (async function* () {
            yield ok('started');
            await new Promise<void>(resolve => {
              if (producer.signal.aborted) { observedAbort = true; resolve(); return; }
              producer.signal.addEventListener('abort', () => {
                observedAbort = true;
                resolve();
              }, { once: true });
            });
          })()),
        }),
      })],
    }));

    const sessionEntry = compile(compose({
      name: 'test:ws-session-abort',
      spaces: [gatewayWebSocketSpace],
      request: INBOUND_WS_REQUEST,
      response: INBOUND_WS_RESPONSE,
      stages: [createWebSocketSessionStage({
        name: 'test:ws-session-abort:stage',
        createSession: ctx => {
          let activeCancel: (() => void) | undefined;
          let queue = Promise.resolve();
          return {
            onMessage: () => {
              queue = queue.then(async () => {
                const call = ctx.scope.run(slowTurn, {}, {});
                let cancelled = false;
                const cancelCall = (): void => {
                  if (!cancelled) {
                    cancelled = true;
                    ctx.scope.cancel(call);
                  }
                };
                activeCancel = cancelCall;
                try {
                  const res = await call;
                  const reader = ctx.scope.open(res.chunks);
                  try {
                    for await (const item of reader) {
                      if (item.ok) ctx.emit(wsTextMessage(item.value));
                    }
                  } finally {
                    reader.discard();
                  }
                } finally {
                  activeCancel = undefined;
                  cancelCall();
                }
              });
            },
            onClose: async () => {
              activeCancel?.();
              await queue;
            },
          };
        },
      })],
    }));

    const abortController = new AbortController();
    const bg: Promise<unknown>[] = [];
    const host = createHostScope({
      signal: abortController.signal,
      waitUntil: p => { bg.push(p); },
    });

    const inbound = createStream(host, producer => (async function* () {
      yield ok<WebSocketMessage>(wsTextMessage('go'));
      await new Promise<void>(resolve => {
        if (producer.signal.aborted) { resolve(); return; }
        producer.signal.addEventListener('abort', () => resolve(), { once: true });
      });
    })());

    const call = host.run(sessionEntry, {
      'inbound.http.url': 'https://gateway.test/ws',
      'inbound.http.headers': [],
      'inbound.ws.messages': inbound,
    }, dummyWsServices);
    const res = await call;
    expect(res['inbound.ws.response'].headers).toEqual([]);
    const outReader = host.open(res['inbound.ws.response'].messages);

    const first = await outReader.next();
    expect(first.done).toBe(false);
    if (!first.done && first.value.ok) {
      expect(webSocketMessageText(first.value.value)).toBe('started');
    }

    abortController.abort();
    const eof = await outReader.next();
    expect(eof.done).toBe(true);

    host.cancel(call);
    outReader.discard();
    host.close();
    await Promise.all(bg);

    expect(observedAbort).toBe(true);
  });

  it('completes outbound stream cleanly on server-initiated ctx.close() while inbound stream stays open', async () => {
    let closeCalls = 0;
    let triggerServerClose: (() => void) | null = null;

    const sessionEntry = compile(compose({
      name: 'test:ws-session-server-close',
      spaces: [gatewayWebSocketSpace],
      request: INBOUND_WS_REQUEST,
      response: INBOUND_WS_RESPONSE,
      stages: [createWebSocketSessionStage({
        name: 'test:ws-session-server-close:stage',
        createSession: ctx => {
          triggerServerClose = () => {
            ctx.emit(wsTextMessage('farewell'));
            ctx.close();
          };
          return {
            onMessage: () => {},
            onClose: () => { closeCalls += 1; },
          };
        },
      })],
    }));

    let markInboundBlocked!: () => void;
    const inboundBlocked = new Promise<void>(resolve => { markInboundBlocked = resolve; });

    const abortController = new AbortController();
    const bg: Promise<unknown>[] = [];
    const host = createHostScope({
      signal: abortController.signal,
      waitUntil: p => { bg.push(p); },
    });

    const inbound = createStream(host, producer => (async function* () {
      yield ok<WebSocketMessage>(wsTextMessage('hello'));
      markInboundBlocked();
      await new Promise<void>(resolve => {
        if (producer.signal.aborted) { resolve(); return; }
        producer.signal.addEventListener('abort', () => resolve(), { once: true });
      });
    })());

    const call = host.run(sessionEntry, {
      'inbound.http.url': 'https://gateway.test/ws',
      'inbound.http.headers': [],
      'inbound.ws.messages': inbound,
    }, dummyWsServices);
    const res = await call;
    const outReader = host.open(res['inbound.ws.response'].messages);

    // Pull once so the outbound generator starts the inbound pump and blocks on the open inbound stream.
    const firstPull = outReader.next();
    await inboundBlocked;
    expect(triggerServerClose).not.toBeNull();
    triggerServerClose!();

    const first = await firstPull;
    expect(first.done).toBe(false);
    if (!first.done && first.value.ok) {
      expect(webSocketMessageText(first.value.value)).toBe('farewell');
    }

    const eof = await outReader.next();
    expect(eof.done).toBe(true);
    expect(abortController.signal.aborted).toBe(false);
    expect(closeCalls).toBe(1);

    // Host aborts the connection after outbound EOF, unblocking the open inbound stream's disposal drain.
    abortController.abort();
    host.cancel(call);
    outReader.discard();
    host.close();
    await Promise.all(bg);

    expect(closeCalls).toBe(1);
  });
});
