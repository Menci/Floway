import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';

import {
  servePipelineWebSocket,
  webSocketMessageUtf8ChunksForTesting,
  webSocketMessageUtf8ReachesThresholdForTesting,
} from '../../src/hosts/websocket.ts';
import {
  createWebSocketSessionStage,
  gatewayWebSocketSpace,
  INBOUND_WS_REQUEST,
  INBOUND_WS_RESPONSE,
  wsTextMessage,
} from '../../src/pipelines/common/index.ts';
import { createTestPipelineEnv, makeTestApiKey } from '../pipelines/common/test-fixtures.ts';
import {
  type AuthVars,
  initBackgroundSchedulerResolver,
  initGatewayRuntimeBindingsResolver,
  initWebSocketUpgradeResolver,
  type WebSocketHandlers,
  type WebSocketSocket,
} from '@floway-dev/gateway-runtime';
import { trackBackground } from '@floway-dev/gateway-runtime/testing';
import { compile, compose } from '@floway-dev/pipeline';
import { initEnv, initExternalResourceFetcher, initRuntimeKind } from '@floway-dev/platform';

const waitFor = async (predicate: () => boolean, timeoutMs = 800): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for WebSocket host condition');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
};

afterEach(() => {
  initWebSocketUpgradeResolver(null);
  initBackgroundSchedulerResolver(_c => trackBackground);
});

describe('servePipelineWebSocket (protocol-agnostic host)', () => {
  it('returns 426 for non-WebSocket requests, forwards repeated inbound.ws.response headers on upgrade, and relays text and binary frames over one host.run()', async () => {
    const apiKey = makeTestApiKey();
    const env = createTestPipelineEnv({ auth: { apiKey } });
    await env.repo.apiKeys.save(apiKey);
    const bg: Promise<unknown>[] = [];

    initRuntimeKind('node');
    initEnv(() => undefined);
    initExternalResourceFetcher(env.services.externalResourceFetcher);
    initBackgroundSchedulerResolver(_c => p => { bg.push(p); });
    initGatewayRuntimeBindingsResolver(() => env.bindings);

    let capturedHandlers: WebSocketHandlers | null = null;
    let capturedUpgradeHeaders: ReadonlyArray<readonly [string, string]> | undefined;
    initWebSocketUpgradeResolver(async (_c, handlers, upgradeHeaders) => {
      capturedHandlers = handlers;
      capturedUpgradeHeaders = upgradeHeaders;
      return new Response(null, {
        status: 200,
        headers: new Headers(upgradeHeaders?.map(([name, value]) => [name, value])),
      });
    });

    const seenHeaders: Array<readonly [string, string]> = [];
    const echoEntry = compile(compose({
      name: 'test:generic-ws-echo',
      spaces: [gatewayWebSocketSpace],
      request: INBOUND_WS_REQUEST,
      response: INBOUND_WS_RESPONSE,
      stages: [
        createWebSocketSessionStage({
          name: 'test:generic-ws-echo:session',
          headers: [['x-custom-ws', '1'], ['x-custom-ws', '2']],
          createSession: ctx => {
            for (const [k, v] of ctx.headers) {
              if (typeof v === 'string') seenHeaders.push([k, v]);
            }
            // Server-initiated greeting emitted immediately before any client message.
            ctx.emit(wsTextMessage('welcome'));
            return {
              onMessage: msg => {
                if (msg.kind === 'text') {
                  ctx.emit(wsTextMessage(`echo:${msg.text}`));
                } else {
                  ctx.emit({ kind: 'binary', bytes: new Uint8Array([...msg.bytes, 0xff]) });
                }
              },
            };
          },
        }),
      ],
    }));

    const app = new Hono<{ Variables: AuthVars }>();
    app.use('*', async (c, next) => {
      c.set('apiKey', env.services.auth.apiKey);
      c.set('user', env.services.auth.user);
      c.set('clientSettings', env.services.auth.clientSettings);
      return await next();
    });
    app.get('/ws', c => servePipelineWebSocket(c, {
      entry: echoEntry,
    }));

    const nonUpgrade = await app.fetch(new Request('https://gateway.test/ws', { method: 'GET' }));
    expect(nonUpgrade.status).toBe(426);

    const upgraded = await app.fetch(new Request('https://gateway.test/ws', {
      method: 'GET',
      headers: {
        upgrade: 'websocket',
        authorization: `Bearer ${apiKey.key}`,
        'x-trace-id': 'trace-123',
      },
    }));
    expect(upgraded.status).toBe(200);
    expect(capturedUpgradeHeaders).toEqual([['x-custom-ws', '1'], ['x-custom-ws', '2']]);
    expect(upgraded.headers.get('x-custom-ws')).toBe('1, 2');
    expect(capturedHandlers).not.toBeNull();

    const sent: Array<string | Uint8Array> = [];
    const socket: WebSocketSocket = {
      readyState: 1,
      send: data => { sent.push(data); },
    };

    capturedHandlers!.onOpen?.({}, socket);
    await waitFor(() => sent.length === 1);
    expect(sent[0]).toBe('welcome');

    capturedHandlers!.onMessage({ data: 'hello' }, socket);
    capturedHandlers!.onMessage({ data: new Uint8Array([1, 2, 3]) }, socket);
    await waitFor(() => sent.length === 3);

    expect(sent[1]).toBe('echo:hello');
    expect(Array.from(sent[2] as Uint8Array)).toEqual([1, 2, 3, 0xff]);

    // Auth header stripped; non-auth upgrade header preserved.
    expect(seenHeaders.some(([k]) => k.toLowerCase() === 'authorization')).toBe(false);
    expect(seenHeaders.some(([k, v]) => k.toLowerCase() === 'x-trace-id' && v === 'trace-123')).toBe(true);

    capturedHandlers!.onClose({}, socket);
    await Promise.all(bg);
  });

  it('requires initWebSocketUpgradeResolver and resolves server-initiated ctx.close() cleanly while client socket stays open', async () => {
    const apiKey = makeTestApiKey();
    const env = createTestPipelineEnv({ auth: { apiKey } });
    await env.repo.apiKeys.save(apiKey);
    const bg: Promise<unknown>[] = [];

    initRuntimeKind('node');
    initEnv(() => undefined);
    initExternalResourceFetcher(env.services.externalResourceFetcher);
    initBackgroundSchedulerResolver(_c => p => { bg.push(p); });
    initGatewayRuntimeBindingsResolver(() => env.bindings);

    let onCloseCalls = 0;
    let triggerServerClose: (() => void) | null = null;
    const entry = compile(compose({
      name: 'test:server-close-ws',
      spaces: [gatewayWebSocketSpace],
      request: INBOUND_WS_REQUEST,
      response: INBOUND_WS_RESPONSE,
      stages: [
        createWebSocketSessionStage({
          name: 'test:server-close-ws:session',
          createSession: ctx => {
            triggerServerClose = () => {
              ctx.emit(wsTextMessage('goodbye'));
              ctx.close();
            };
            return {
              onMessage: () => {},
              onClose: () => { onCloseCalls += 1; },
            };
          },
        }),
      ],
    }));

    const unhandledErrors: Error[] = [];
    const app = new Hono<{ Variables: AuthVars }>();
    app.onError((error, c) => {
      unhandledErrors.push(error);
      return c.text(error.message, 500);
    });
    app.use('*', async (c, next) => {
      c.set('apiKey', env.services.auth.apiKey);
      c.set('user', env.services.auth.user);
      c.set('clientSettings', env.services.auth.clientSettings);
      return await next();
    });
    app.get('/ws', c => servePipelineWebSocket(c, { entry }));

    const missingResolverRes = await app.fetch(new Request('https://gateway.test/ws', {
      method: 'GET',
      headers: { upgrade: 'websocket' },
    }));
    expect(missingResolverRes.status).toBe(500);
    expect(unhandledErrors.map(e => e.message)).toEqual(['WebSocket upgrade resolver not initialized']);

    let capturedHandlers: WebSocketHandlers | null = null;
    initWebSocketUpgradeResolver(async (_c, handlers) => {
      capturedHandlers = handlers;
      return new Response(null, { status: 200 });
    });

    const upgraded = await app.fetch(new Request('https://gateway.test/ws', {
      method: 'GET',
      headers: { upgrade: 'websocket' },
    }));
    expect(upgraded.status).toBe(200);
    expect(capturedHandlers).not.toBeNull();

    const sent: Array<string | Uint8Array> = [];
    const closeCalls: Array<{ readonly code: number | undefined; readonly reason: string | undefined }> = [];
    const socket: WebSocketSocket = {
      readyState: 1,
      send: data => { sent.push(data); },
      // Deliberately never echo `onClose` back to verify server-close does not wait on client close.
      close: (code, reason) => { closeCalls.push({ code, reason }); },
    };

    capturedHandlers!.onOpen?.({}, socket);
    expect(triggerServerClose).not.toBeNull();
    triggerServerClose!();

    await waitFor(() => closeCalls.length === 1);
    await Promise.all(bg);

    expect(sent).toEqual(['goodbye']);
    expect(closeCalls).toEqual([{ code: 1000, reason: undefined }]);
    expect(onCloseCalls).toBe(1);
  });

  it('checks WebSocket message UTF-8 byte thresholds across fast paths and multi-byte text', () => {
    expect(webSocketMessageUtf8ReachesThresholdForTesting({ kind: 'text', text: 'a'.repeat(10) }, 10)).toBe(true);
    expect(webSocketMessageUtf8ReachesThresholdForTesting({ kind: 'text', text: 'a'.repeat(3) }, 10)).toBe(false);
    // 4 CJK characters = 4 UTF-16 code units = 12 UTF-8 bytes.
    expect(webSocketMessageUtf8ReachesThresholdForTesting({ kind: 'text', text: '中文测试' }, 12)).toBe(true);
    // 3 surrogate-pair emojis = 6 UTF-16 code units = 12 UTF-8 bytes.
    expect(webSocketMessageUtf8ReachesThresholdForTesting({ kind: 'text', text: '😀😀😀' }, 12)).toBe(true);
    expect(webSocketMessageUtf8ReachesThresholdForTesting({ kind: 'text', text: '😀😀😀' }, 13)).toBe(false);
    expect(webSocketMessageUtf8ReachesThresholdForTesting({ kind: 'binary', bytes: new Uint8Array(10) }, 10)).toBe(true);
    expect(webSocketMessageUtf8ReachesThresholdForTesting({ kind: 'binary', bytes: new Uint8Array(9) }, 10)).toBe(false);
  });

  it('yields non-aliasing UTF-8 text chunks without splitting surrogate pairs and slices binary messages', () => {
    const sample = 'ab😀cd中ef😀gh';
    const chunks = [...webSocketMessageUtf8ChunksForTesting({ kind: 'text', text: sample }, 5)];

    const expected = new TextEncoder().encode(sample);
    const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
    expect(total).toBe(expected.byteLength);
    expect(chunks.length).toBeGreaterThan(2);
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    expect(new TextDecoder('utf-8', { fatal: true }).decode(merged)).toBe(sample);

    const binaryChunks = [...webSocketMessageUtf8ChunksForTesting({ kind: 'binary', bytes: expected }, 4)];
    expect(binaryChunks.length).toBe(Math.ceil(expected.byteLength / 4));
    expect(binaryChunks[0]!.byteLength).toBe(4);
    expect(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(binaryChunks))).toBe(sample);
  });
});
