import { describe, expect, it } from 'vitest';

import { createOutboundWebSocketSlot } from '../../../../src/pipelines/common/lib/outbound-websocket.ts';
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

    // Dispatch 1: opens socket for up_a v1 openaiResponses, writes opaque state.
    await slot.dispatch.prepareForDispatch({ upstreamId: upA.id, upstreamVersion: upA.version, op: 'openaiResponses' });
    const h1 = await slot.service.acquire({
      upstream: upA,
      connectionKey: 'key_a',
      url: 'wss://a.example/v1/responses',
      headers: [],
      signal,
    });
    expect(h1.reused).toBe(false);
    slot.service.setState(h1.generation, { responseId: 'resp_1' });
    expect(created).toHaveLength(1);
    expect(created[0]!.connection.isOpen).toBe(true);

    // Dispatch 2: same target reuses up_a socket and sees opaque state.
    await slot.dispatch.prepareForDispatch({ upstreamId: upA.id, upstreamVersion: upA.version, op: 'openaiResponses' });
    expect(slot.service.peekState('key_a')?.state).toEqual({ responseId: 'resp_1' });
    const h2 = await slot.service.acquire({
      upstream: upA,
      connectionKey: 'key_a',
      url: 'wss://a.example/v1/responses',
      headers: [],
      signal,
    });
    expect(h2.reused).toBe(true);
    expect(h2.generation).toBe(h1.generation);
    expect(created).toHaveLength(1);

    // Dispatch 3: same target falling back to HTTP (e.g. oversized message) keeps the live socket open.
    await slot.dispatch.prepareForDispatch({ upstreamId: upA.id, upstreamVersion: upA.version, op: 'openaiResponses' });
    expect(created[0]!.connection.isOpen).toBe(true);

    // Dispatch 4: switching to a different protocol op on the same upstream closes the held socket.
    await slot.dispatch.prepareForDispatch({ upstreamId: upA.id, upstreamVersion: upA.version, op: 'openaiChatCompletions' });
    expect(created[0]!.connection.isOpen).toBe(false);
    expect(created[0]!.closeCalls()).toBe(1);

    // Dispatch 5: open again on up_a v1, then reload up_a to v2 -> closes v1 socket before entering v2.
    await slot.dispatch.prepareForDispatch({ upstreamId: upA.id, upstreamVersion: upA.version, op: 'openaiResponses' });
    await slot.service.acquire({
      upstream: upA,
      connectionKey: 'key_a',
      url: 'wss://a.example/v1/responses',
      headers: [],
      signal,
    });
    expect(created[1]!.connection.isOpen).toBe(true);
    await slot.dispatch.prepareForDispatch({ upstreamId: upAv2.id, upstreamVersion: upAv2.version, op: 'openaiResponses' });
    expect(created[1]!.connection.isOpen).toBe(false);
    expect(created[1]!.closeCalls()).toBe(1);

    // Dispatch 6: switching from WS upstream up_b to a black-box non-WS upstream closes up_b's socket before calling it.
    await slot.dispatch.prepareForDispatch({ upstreamId: upB.id, upstreamVersion: upB.version, op: 'openaiResponses' });
    await slot.service.acquire({
      upstream: upB,
      connectionKey: 'key_b',
      url: 'wss://b.example/v1/responses',
      headers: [],
      signal,
    });
    expect(created[2]!.connection.isOpen).toBe(true);
    await slot.dispatch.prepareForDispatch({ upstreamId: upHttp.id, upstreamVersion: upHttp.version, op: 'openaiResponses' });
    expect(created[2]!.connection.isOpen).toBe(false);
    expect(created[2]!.closeCalls()).toBe(1);

    // Cooldown expires cleanly based on clock.
    slot.service.markHttpFallbackCooldown('key_b', 60_000);
    expect(slot.service.isHttpFallbackCoolingDown('key_b')).toBe(true);
    nowMs += 60_000;
    expect(slot.service.isHttpFallbackCoolingDown('key_b')).toBe(false);

    // closeAll tears down active socket and rejects further acquires.
    await slot.service.acquire({
      upstream: upA,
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
      connectionKey: 'key_a',
      url: 'wss://a.example/v1/responses',
      headers: [],
      signal,
    })).rejects.toThrow(/closed/i);
  });

  it('omits ws and wsDispatch from subRequestServices() so sub-requests never touch parent WS state', () => {
    const slot = createOutboundWebSocketSlot({
      webSocketDialer: () => async () => makeMockConnection('unused').connection,
    });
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
      ws: slot.service,
      wsDispatch: slot.dispatch,
    });

    expect(parent.ws).toBe(slot.service);
    expect(parent.wsDispatch).toBe(slot.dispatch);
    expect(parent.subRequestServices().ws).toBeUndefined();
    expect(parent.subRequestServices().wsDispatch).toBeUndefined();
  });
});
