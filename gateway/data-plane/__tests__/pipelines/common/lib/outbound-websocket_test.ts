import { describe, expect, it } from 'vitest';

import { createOutboundWebSocketSlot } from '../../../../src/pipelines/common/lib/outbound-websocket.ts';
import { createGatewayServices } from '../../../../src/pipelines/common/services.ts';
import { createTestPipelineEnv, makeTestApiKey, makeTestUser } from '../test-fixtures.ts';
import { resolveClientSettings } from '@floway-dev/gateway-contracts';
import type { WebSocketClientConnection, WebSocketCloseInfo } from '@floway-dev/http';
import { stubUpstreamSnapshot } from '@floway-dev/upstream/testing';

const makeMockConnection = (id: string) => {
  let open = true;
  let closeInfo: WebSocketCloseInfo | null = null;
  let closeCalls = 0;
  let resolveClosed!: (info: WebSocketCloseInfo) => void;
  const closed = new Promise<WebSocketCloseInfo>(resolve => {
    resolveClosed = resolve;
  });

  const finish = (info: WebSocketCloseInfo): void => {
    if (!open) return;
    open = false;
    closeInfo = info;
    resolveClosed(info);
  };

  const connection: WebSocketClientConnection = {
    responseHeaders: [['x-conn-id', id]],
    readable: new ReadableStream({ start(c) { c.close(); } }),
    sendText: async () => {},
    sendBinary: async () => {},
    get isOpen() { return open; },
    get closeInfo() { return closeInfo; },
    closed,
    async close(code = 1000, reason = '') {
      closeCalls++;
      finish({ code, reason, wasClean: true });
    },
    async abort(reason?: unknown) {
      closeCalls++;
      finish({ code: 1011, reason: String(reason ?? ''), wasClean: false });
    },
  };

  return {
    id,
    connection,
    closeCalls: () => closeCalls,
    triggerRemoteClose: () => finish({ code: 1001, reason: 'server restart', wasClean: true }),
  };
};

describe('createOutboundWebSocketSlot', () => {
  it('reuses active socket for matching target and closes previous socket on upstream switch, version reload, or protocol op switch', async () => {
    let nowMs = 1_000;
    const created: ReturnType<typeof makeMockConnection>[] = [];
    const slot = createOutboundWebSocketSlot({
      now: () => nowMs,
      webSocketDialer: () => async () => {
        const conn = makeMockConnection(`conn_${created.length + 1}`);
        created.push(conn);
        return conn.connection;
      },
    });

    const upA = stubUpstreamSnapshot({ id: 'up_a', version: 1 });
    const upAv2 = stubUpstreamSnapshot({ id: 'up_a', version: 2 });
    const upB = stubUpstreamSnapshot({ id: 'up_b', version: 1 });
    const upHttp = stubUpstreamSnapshot({ id: 'up_http', version: 1 });
    const signal = new AbortController().signal;

    await slot.evictMismatched({ upstreamId: upA.id, upstreamVersion: upA.version, op: 'openaiResponses' });
    const h1 = await slot.service.acquire({
      upstream: upA,
      op: 'openaiResponses',
      connectionKey: 'key_a',
      url: 'wss://a.example/v1/responses',
      headers: [],
      signal,
    });
    expect(h1.reused).toBe(false);
    const gen1 = slot.service.activeGeneration('key_a')!;
    slot.service.setState(gen1, { responseId: 'resp_1' });
    expect(created).toHaveLength(1);
    expect(created[0]!.connection.isOpen).toBe(true);

    await slot.evictMismatched({ upstreamId: upA.id, upstreamVersion: upA.version, op: 'openaiResponses' });
    expect(slot.service.peekState('key_a')).toEqual({ responseId: 'resp_1' });
    const h2 = await slot.service.acquire({
      upstream: upA,
      op: 'openaiResponses',
      connectionKey: 'key_a',
      url: 'wss://a.example/v1/responses',
      headers: [],
      signal,
    });
    expect(h2.reused).toBe(true);
    expect(slot.service.activeGeneration('key_a')).toBe(gen1);
    expect(created).toHaveLength(1);

    await slot.evictMismatched({ upstreamId: upA.id, upstreamVersion: upA.version, op: 'openaiChatCompletions' });
    expect(created[0]!.connection.isOpen).toBe(false);
    expect(created[0]!.closeCalls()).toBe(1);

    await slot.evictMismatched({ upstreamId: upA.id, upstreamVersion: upA.version, op: 'openaiResponses' });
    await slot.service.acquire({
      upstream: upA,
      op: 'openaiResponses',
      connectionKey: 'key_a',
      url: 'wss://a.example/v1/responses',
      headers: [],
      signal,
    });
    expect(created[1]!.connection.isOpen).toBe(true);
    await slot.evictMismatched({ upstreamId: upAv2.id, upstreamVersion: upAv2.version, op: 'openaiResponses' });
    expect(created[1]!.connection.isOpen).toBe(false);
    expect(created[1]!.closeCalls()).toBe(1);

    await slot.evictMismatched({ upstreamId: upB.id, upstreamVersion: upB.version, op: 'openaiResponses' });
    await slot.service.acquire({
      upstream: upB,
      op: 'openaiResponses',
      connectionKey: 'key_b',
      url: 'wss://b.example/v1/responses',
      headers: [],
      signal,
    });
    expect(created[2]!.connection.isOpen).toBe(true);
    await slot.evictMismatched({ upstreamId: upHttp.id, upstreamVersion: upHttp.version, op: 'openaiResponses' });
    expect(created[2]!.connection.isOpen).toBe(false);
    expect(created[2]!.closeCalls()).toBe(1);

    slot.service.markHttpFallbackCooldown('key_b', 60_000);
    expect(slot.service.isHttpFallbackCoolingDown('key_b')).toBe(true);
    nowMs += 60_000;
    expect(slot.service.isHttpFallbackCoolingDown('key_b')).toBe(false);

    await slot.service.acquire({
      upstream: upA,
      op: 'openaiResponses',
      connectionKey: 'key_a',
      url: 'wss://a.example/v1/responses',
      headers: [],
      signal,
    });
    expect(created[3]!.connection.isOpen).toBe(true);
    await slot.closeAll();
    expect(created[3]!.connection.isOpen).toBe(false);
    await expect(slot.service.acquire({
      upstream: upA,
      op: 'openaiResponses',
      connectionKey: 'key_a',
      url: 'wss://a.example/v1/responses',
      headers: [],
      signal,
    })).rejects.toThrow(/closed/i);
  });

  it('omits ws and evictMismatchedOutboundWebSocket from subRequestServices() so sub-requests never touch parent WS state', () => {
    const slot = createOutboundWebSocketSlot({
      webSocketDialer: () => async () => makeMockConnection('unused').connection,
    });
    const env = createTestPipelineEnv();
    const parent = createGatewayServices({
      auth: {
        user: makeTestUser(),
        apiKey: makeTestApiKey(),
        upstreamIds: null,
        clientSettings: resolveClientSettings({}),
      },
      startedAt: Date.now(),
      runtimeLocation: 'TEST',
      bindings: env.bindings,
      dump: null,
      outboundWebSocket: slot,
      clientSignal: env.services.clientSignal,
      onAfterDrain: env.services.onAfterDrain,
    });

    expect(parent.ws).toBe(slot.service);
    expect(parent.evictMismatchedOutboundWebSocket).toBe(slot.evictMismatched);
    expect(parent.subRequestServices().ws).toBeUndefined();
    expect(parent.subRequestServices().evictMismatchedOutboundWebSocket).toBeUndefined();
  });

  it('detaches the active socket so closeAll and subsequent turns do not touch it while discard and close callback remain idempotent', async () => {
    const created: ReturnType<typeof makeMockConnection>[] = [];
    const slot = createOutboundWebSocketSlot({
      webSocketDialer: () => async () => {
        const conn = makeMockConnection(`conn_${created.length + 1}`);
        created.push(conn);
        return conn.connection;
      },
    });
    const upA = stubUpstreamSnapshot({ id: 'up_a', version: 1 });
    const signal = new AbortController().signal;

    expect(slot.detachActive()).toBeNull();

    const h1 = await slot.service.acquire({
      upstream: upA,
      op: 'openaiResponses',
      connectionKey: 'key_a',
      url: 'wss://a.example/v1/responses',
      headers: [],
      signal,
    });
    const gen1 = slot.service.activeGeneration('key_a')!;
    slot.service.setState(gen1, { responseId: 'resp_1' });

    const closeDetached = slot.detachActive();
    expect(closeDetached).not.toBeNull();
    expect(slot.detachActive()).toBeNull();
    expect(created[0]!.connection.isOpen).toBe(true);
    expect(slot.service.activeGeneration('key_a')).toBeNull();
    expect(slot.service.peekState('key_a')).toBeNull();

    const h2 = await slot.service.acquire({
      upstream: upA,
      op: 'openaiResponses',
      connectionKey: 'key_a',
      url: 'wss://a.example/v1/responses',
      headers: [],
      signal,
    });
    expect(h2.reused).toBe(false);
    expect(created).toHaveLength(2);
    expect(created[0]!.connection.isOpen).toBe(true);
    expect(created[1]!.connection.isOpen).toBe(true);

    await slot.closeAll();
    expect(created[1]!.connection.isOpen).toBe(false);
    expect(created[0]!.connection.isOpen).toBe(true);

    await h1.discard('drain timeout');
    expect(created[0]!.connection.isOpen).toBe(false);
    expect(created[0]!.closeCalls()).toBe(1);
    await closeDetached!();
    expect(created[0]!.closeCalls()).toBe(1);
  });
});
