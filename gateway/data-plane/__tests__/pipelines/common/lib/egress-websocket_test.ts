import { describe, expect, it } from 'vitest';

import { createEgressWebSocketSlot } from '../../../../src/pipelines/common/lib/egress-websocket.ts';
import { createGatewayServices } from '../../../../src/pipelines/common/services.ts';
import { InMemoryRepo } from '@floway-dev/gateway-repo/testing';
import type { GatewayRuntimeBindings } from '@floway-dev/gateway-runtime';
import type { WebSocketClientConnection, WebSocketCloseInfo } from '@floway-dev/http';
import { MemoryFileStore } from '@floway-dev/test-utils';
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

describe('createEgressWebSocketSlot', () => {
  it('reuses active socket for matching key, closes previous socket on upstream switch, and closes stale socket on HTTP-only reconcile', async () => {
    let nowMs = 1_000;
    const created: ReturnType<typeof makeMockConnection>[] = [];
    const slot = createEgressWebSocketSlot({
      now: () => nowMs,
      webSocketDialer: () => async () => {
        const conn = makeMockConnection(`conn_${created.length + 1}`);
        created.push(conn);
        return conn.connection;
      },
    });

    const upA = stubUpstreamSnapshot({ id: 'up_a', version: 1 });
    const upB = stubUpstreamSnapshot({ id: 'up_b', version: 1 });
    const signal = new AbortController().signal;

    // Turn 1: opens socket for up_a, marks active, writes L1, reconcile keeps it open.
    const turn1 = slot.createTurnView();
    const h1 = await turn1.service.acquire({
      upstream: upA,
      connectionKey: 'key_a',
      url: 'wss://a.example/v1/responses',
      headers: [],
      signal,
    });
    expect(h1.reused).toBe(false);
    h1.markTurnActive();
    turn1.service.setLocalRecord(h1.generation, {
      scopeKey: 's_a',
      upstreamModelId: 'm1',
      requestPropsHash: 'p1',
      prefixHash: 'h1',
      responseId: 'resp_1',
      durable: false,
    });
    await turn1.reconcile();
    expect(created).toHaveLength(1);
    expect(created[0]!.connection.isOpen).toBe(true);

    // Turn 2: reuses up_a socket and sees L1.
    const turn2 = slot.createTurnView();
    expect(turn2.service.peekLocalRecord('key_a')?.record.responseId).toBe('resp_1');
    const h2 = await turn2.service.acquire({
      upstream: upA,
      connectionKey: 'key_a',
      url: 'wss://a.example/v1/responses',
      headers: [],
      signal,
    });
    expect(h2.reused).toBe(true);
    expect(h2.generation).toBe(h1.generation);
    h2.markTurnActive();
    await turn2.reconcile();
    expect(created).toHaveLength(1);

    // Turn 3: switches to up_b -> immediately closes up_a's socket before opening up_b's.
    const turn3 = slot.createTurnView();
    const h3 = await turn3.service.acquire({
      upstream: upB,
      connectionKey: 'key_b',
      url: 'wss://b.example/v1/responses',
      headers: [],
      signal,
    });
    expect(created[0]!.connection.isOpen).toBe(false);
    expect(created[0]!.closeCalls()).toBe(1);
    expect(created).toHaveLength(2);
    expect(h3.reused).toBe(false);
    h3.markTurnActive();
    await turn3.reconcile();
    expect(created[1]!.connection.isOpen).toBe(true);

    // Turn 4: fails over to an HTTP-only upstream (does not mark up_b active) -> reconcile closes stale up_b socket.
    const turn4 = slot.createTurnView();
    await turn4.reconcile();
    expect(created[1]!.connection.isOpen).toBe(false);
    expect(created[1]!.closeCalls()).toBe(1);

    // Cooldown expires cleanly based on clock.
    turn4.service.markHttpFallbackCooldown('key_b', 60_000);
    expect(turn4.service.isHttpFallbackCoolingDown('key_b')).toBe(true);
    nowMs += 60_000;
    expect(turn4.service.isHttpFallbackCoolingDown('key_b')).toBe(false);

    // closeAll tears down active socket and rejects further acquires.
    const turn5 = slot.createTurnView();
    await turn5.service.acquire({
      upstream: upA,
      connectionKey: 'key_a',
      url: 'wss://a.example/v1/responses',
      headers: [],
      signal,
    });
    expect(created[2]!.connection.isOpen).toBe(true);
    await slot.closeAll();
    expect(created[2]!.connection.isOpen).toBe(false);
    await expect(turn5.service.acquire({
      upstream: upA,
      connectionKey: 'key_a',
      url: 'wss://a.example/v1/responses',
      headers: [],
      signal,
    })).rejects.toThrow(/closed/i);
  });

  it('omits egressWebSocket from subRequestServices() so sub-requests always use HTTP', () => {
    const slot = createEgressWebSocketSlot({
      webSocketDialer: () => async () => makeMockConnection('unused').connection,
    });
    const turn = slot.createTurnView();
    const repo = new InMemoryRepo();
    const bindings: GatewayRuntimeBindings = {
      repo,
      fileStore: new MemoryFileStore(),
      imageProcessor: {
        resize: async () => { throw new Error('unused'); },
        getSize: () => { throw new Error('unused'); },
      } as unknown as GatewayRuntimeBindings['imageProcessor'],
      externalResourceFetcher: {
        fetch: async () => { throw new Error('unused'); },
      } as unknown as GatewayRuntimeBindings['externalResourceFetcher'],
      dumpStore: {} as GatewayRuntimeBindings['dumpStore'],
      dumpBroker: {} as GatewayRuntimeBindings['dumpBroker'],
    };

    const parent = createGatewayServices({
      auth: {
        user: { id: 1, username: 'u', role: 'admin', enabled: true, createdAt: '', updatedAt: '' } as unknown as Parameters<typeof createGatewayServices>[0]['auth']['user'],
        apiKey: {
          id: 'k1',
          userId: 'u1',
          name: 'key',
          key: 'sk-test',
          enabled: true,
          upstreamIds: null,
          dumpRetentionSeconds: null,
          serverSecret: 'secret',
          createdAt: '',
          updatedAt: '',
        } as unknown as Parameters<typeof createGatewayServices>[0]['auth']['apiKey'],
        upstreamIds: null,
        clientSettings: {} as unknown as Parameters<typeof createGatewayServices>[0]['auth']['clientSettings'],
      },
      startedAt: Date.now(),
      runtimeLocation: 'TEST',
      bindings,
      dump: null,
      egressWebSocket: turn.service,
    });

    expect(parent.egressWebSocket).toBe(turn.service);
    expect(parent.subRequestServices().egressWebSocket).toBeUndefined();
  });
});
