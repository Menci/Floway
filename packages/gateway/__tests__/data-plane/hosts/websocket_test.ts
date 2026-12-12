import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';

import { servePipelineWebSocket } from '../../../src/data-plane/hosts/websocket.ts';
import {
  createWebSocketSessionStage,
  gatewayWebSocketSpace,
  INBOUND_WS_REQUEST,
  INBOUND_WS_RESPONSE,
  wsBinaryMessage,
  wsTextMessage,
} from '../../../src/data-plane/pipelines/common/index.ts';
import type { AuthVars } from '../../../src/middleware/auth.ts';
import { initBackgroundSchedulerResolver } from '../../../src/runtime/background.ts';
import { initGatewayRuntimeBindingsResolver } from '../../../src/runtime/bindings.ts';
import {
  initWebSocketUpgradeResolver,
  type WebSocketHandlers,
  type WebSocketSocket,
} from '../../../src/runtime/websocket.ts';
import { trackBackground } from '../../test-utils/background-tracker.ts';
import { createTestPipelineEnv, makeTestApiKey } from '../pipelines/common/test-fixtures.ts';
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
                  ctx.emit(wsBinaryMessage(new Uint8Array([...msg.bytes, 0xff])));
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
});
