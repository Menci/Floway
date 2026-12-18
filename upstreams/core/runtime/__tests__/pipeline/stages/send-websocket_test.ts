import { describe, expect, it } from 'vitest';

import type { HttpCaptureRequest } from '../../../src/http/types.ts';
import {
  WebSocketHandshakeRejectedError,
  WebSocketStaleConnectionError,
  type OutboundWebSocketHandle,
  type UpstreamWebSocketService,
} from '../../../src/outbound-websocket.ts';
import { upstreamSpace } from '../../../src/pipeline/space.ts';
import { createSendWebSocketStage, type SendWebSocketStageOptions } from '../../../src/pipeline/stages/send-websocket.ts';
import { runPipeline, stubUpstreamServices, stubUpstreamSnapshot } from '../helpers.ts';
import {
  isReplayableBody,
  readReplayableBody,
  WebSocketUpgradeRejectedError,
  type HttpHeaderLines,
  type WebSocketClientConnection,
  type WebSocketClientMessage,
  type WebSocketCloseInfo,
} from '@floway-dev/http';
import { compose, getHeader, optional, required } from '@floway-dev/pipeline';

interface FakeWsController {
  readonly connection: WebSocketClientConnection;
  readonly sentTexts: string[];
  readonly pushText: (text: string) => void;
  readonly pushBinary: (bytes: Uint8Array) => void;
  readonly endPeer: (info?: WebSocketCloseInfo) => void;
  readonly closedCount: () => number;
}

const createFakeWsConnection = (
  responseHeaders: HttpHeaderLines = [],
  options: { readonly failSendWith?: Error; readonly onSend?: (text: string) => void } = {},
): FakeWsController => {
  const sentTexts: string[] = [];
  let controller!: ReadableStreamDefaultController<WebSocketClientMessage>;
  let open = true;
  let closeInfo: WebSocketCloseInfo | null = null;
  let closedCalls = 0;
  let resolveClosed!: (info: WebSocketCloseInfo) => void;
  const closed = new Promise<WebSocketCloseInfo>(resolve => {
    resolveClosed = resolve;
  });

  const finish = (info: WebSocketCloseInfo): void => {
    if (!open) return;
    open = false;
    closeInfo = info;
    resolveClosed(info);
    try { controller.close(); } catch { /* already closed */ }
  };

  const readable = new ReadableStream<WebSocketClientMessage>({
    start(c) { controller = c; },
  });

  const connection: WebSocketClientConnection = {
    responseHeaders,
    readable,
    async sendText(payload) {
      if (options.failSendWith !== undefined) throw options.failSendWith;
      if (!open) throw new Error('WebSocket closed');
      if (typeof payload === 'string') {
        sentTexts.push(payload);
        options.onSend?.(payload);
      } else if (isReplayableBody(payload)) {
        const text = new TextDecoder().decode(await readReplayableBody(payload));
        sentTexts.push(text);
        options.onSend?.(text);
      } else {
        const chunks: Uint8Array[] = [];
        const reader = payload.getReader();
        while (true) {
          const step = await reader.read();
          if (step.done) break;
          chunks.push(step.value);
        }
        const total = chunks.reduce((n, c) => n + c.byteLength, 0);
        const buf = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          buf.set(chunk, offset);
          offset += chunk.byteLength;
        }
        const text = new TextDecoder().decode(buf);
        sentTexts.push(text);
        options.onSend?.(text);
      }
    },
    async sendBinary() {},
    get isOpen() { return open; },
    get closeInfo() { return closeInfo; },
    closed,
    async close(code = 1000, reason = '') {
      closedCalls++;
      finish({ code, reason, wasClean: true });
    },
    async abort(reason?: unknown) {
      closedCalls++;
      finish({ code: 1011, reason: reason instanceof Error ? reason.message : String(reason ?? ''), wasClean: false });
    },
  };

  return {
    connection,
    sentTexts,
    pushText: text => controller.enqueue({ kind: 'text', text }),
    pushBinary: bytes => controller.enqueue({ kind: 'binary', bytes }),
    endPeer: (info = { code: 1006, reason: 'eof', wasClean: false }) => finish(info),
    closedCount: () => closedCalls,
  };
};

const createStubWsService = (
  acquireImpl: UpstreamWebSocketService['acquire'],
): UpstreamWebSocketService => ({
  peekLocalRecord: () => null,
  activeGeneration: () => 1,
  isHttpFallbackCoolingDown: () => false,
  markHttpFallbackCooldown: () => {},
  acquire: acquireImpl,
  setLocalRecord: () => {},
  clearLocalRecord: () => {},
  discardActive: async () => {},
});

const makeHandle = (
  fake: FakeWsController,
  overrides: { readonly reused?: boolean; readonly onMarkTurnActive?: () => void; readonly onDiscard?: () => void } = {},
): OutboundWebSocketHandle => ({
  connection: fake.connection,
  connectionKey: 'k1',
  generation: 1,
  reused: overrides.reused ?? false,
  markTurnActive: () => overrides.onMarkTurnActive?.(),
  discard: async reason => {
    overrides.onDiscard?.();
    await fake.connection.abort(reason);
  },
});

const buildPipeline = (stageOptions: SendWebSocketStageOptions = {}) =>
  compose({
    name: 'test:send-websocket',
    spaces: [upstreamSpace],
    request: {
      upstream: required,
      'outbound.http.url': required,
      'outbound.http.headers': required,
      'outbound.ws.connectionKey': required,
      'outbound.ws.message': required,
    },
    response: {
      'outbound.ws.response': required,
      'outbound.dialStartedAt': optional,
    },
    stages: [createSendWebSocketStage(stageOptions)],
  });

const baseReq = {
  upstream: stubUpstreamSnapshot({ id: 'up_1', version: 1 }),
  'outbound.http.url': 'wss://api.example.com/v1/responses',
  'outbound.http.headers': [['Authorization', 'Bearer sk-1']] as const,
  'outbound.ws.connectionKey': 'k1',
  'outbound.ws.message': { kind: 'json' as const, value: { type: 'response.create', model: 'gpt-5', input: [] } },
};

describe('createSendWebSocketStage', () => {
  it('streams raw text frames, filters control events, preserves first-turn handshake headers only once, captures traffic, and keeps socket open after terminal', async () => {
    const fake = createFakeWsConnection([
      ['Upgrade', 'websocket'],
      ['Connection', 'Upgrade'],
      ['x-codex-primary-used-percent', '15'],
    ]);
    const controlEvents: string[] = [];
    let markedActive = 0;
    let discarded = 0;
    let reused = false;

    const captured: HttpCaptureRequest[] = [];
    const capturedChunks: string[] = [];
    let finishedCapture = 0;

    const pipeline = buildPipeline({
      createControlEventHandler: () => event => {
        if (event.type === 'codex.rate_limits') {
          controlEvents.push(String(event.type));
          return true;
        }
        return false;
      },
    });

    const ws = createStubWsService(async () => makeHandle(fake, {
      reused,
      onMarkTurnActive: () => { markedActive++; },
      onDiscard: () => { discarded++; },
    }));

    const runTurn = async () => {
      const frames: string[] = [];
      const result = await runPipeline(
        pipeline,
        baseReq,
        stubUpstreamServices({
          ws,
          http: {
            fetcher: () => { throw new Error('unused'); },
            capture: req => {
              captured.push(req);
              return {
                recordResponse: () => {},
                recordChunk: chunk => { capturedChunks.push(new TextDecoder().decode(chunk)); },
                finish: () => { finishedCapture++; },
                cancel: () => {},
                fail: () => {},
              };
            },
          },
        }),
        {
          onResponse: async (res, host) => {
            const wsRes = res['outbound.ws.response'];
            if (wsRes.ok && wsRes.value.kind === 'ok') {
              for await (const frame of host.open(wsRes.value.messages)) {
                if (frame.ok) frames.push(frame.value);
              }
            }
          },
        },
      );
      return { result, frames };
    };

    // Turn 1 (fresh handshake): control event before response.created + ping + completed.
    fake.pushText(JSON.stringify({ type: 'codex.rate_limits', rate_limits: {} }));
    fake.pushText(JSON.stringify({ type: 'ping' }));
    fake.pushText(JSON.stringify({ type: 'response.created', response: { id: 'resp_1' } }));
    fake.pushText(JSON.stringify({ type: 'response.completed', response: { id: 'resp_1', output: [] } }));
    const turn1 = await runTurn();

    expect(turn1.result.response['outbound.dialStartedAt']).toBeTypeOf('number');
    expect(turn1.result.response['outbound.ws.response'].ok).toBe(true);
    if (turn1.result.response['outbound.ws.response'].ok) {
      const head = turn1.result.response['outbound.ws.response'].value.head;
      expect(getHeader(head.headers, 'x-codex-primary-used-percent')).toBe('15');
      expect(getHeader(head.headers, 'upgrade')).toBeUndefined();
    }
    expect(turn1.frames).toEqual([
      JSON.stringify({ type: 'response.created', response: { id: 'resp_1' } }),
      JSON.stringify({ type: 'response.completed', response: { id: 'resp_1', output: [] } }),
    ]);
    expect(controlEvents).toEqual(['codex.rate_limits']);
    expect(fake.connection.isOpen).toBe(true);
    expect(markedActive).toBe(1);
    expect(discarded).toBe(0);
    expect(captured).toHaveLength(1);
    expect(captured[0]!.method).toBe('WS');
    expect(finishedCapture).toBe(1);

    // Turn 2 (reused socket): must NOT replay stale 101 handshake headers.
    reused = true;
    fake.pushText(JSON.stringify({ type: 'response.completed', response: { id: 'resp_2', output: [] } }));
    const turn2 = await runTurn();
    if (turn2.result.response['outbound.ws.response'].ok) {
      const head = turn2.result.response['outbound.ws.response'].value.head;
      expect(getHeader(head.headers, 'x-codex-primary-used-percent')).toBeUndefined();
    }
    expect(turn2.frames).toEqual([JSON.stringify({ type: 'response.completed', response: { id: 'resp_2', output: [] } })]);
    expect(fake.connection.isOpen).toBe(true);
    expect(discarded).toBe(0);
  });

  it('surfaces pre-stream wrapped error after control events as error-body, keeping socket open for non-401 and discarding on 401', async () => {
    const fake = createFakeWsConnection();
    let discarded = 0;
    const pipeline = buildPipeline({
      createControlEventHandler: () => event => event.type === 'codex.rate_limits',
    });

    fake.pushText(JSON.stringify({ type: 'codex.rate_limits' }));
    fake.pushText(JSON.stringify({
      type: 'error',
      status: 429,
      headers: { 'retry-after': '12' },
      error: { code: 'rate_limit_exceeded', message: 'slow down' },
    }));

    const res = await runPipeline(
      pipeline,
      baseReq,
      stubUpstreamServices({
        ws: createStubWsService(async () => makeHandle(fake, {
          onDiscard: () => { discarded++; },
        })),
      }),
    );

    const wsRes = res.response['outbound.ws.response'];
    expect(wsRes.ok).toBe(true);
    if (wsRes.ok) {
      expect(wsRes.value.kind).toBe('error-body');
      expect(wsRes.value.head.status).toBe(429);
      expect(getHeader(wsRes.value.head.headers, 'retry-after')).toBe('12');
    }
    expect(fake.connection.isOpen).toBe(true);
    expect(discarded).toBe(0);

    // Pre-stream 401 on an open socket must discard it so outer auth retries reconnect.
    fake.pushText(JSON.stringify({
      type: 'error',
      status: 401,
      error: { code: 'invalid_api_key', message: 'expired' },
    }));
    const res401 = await runPipeline(
      pipeline,
      baseReq,
      stubUpstreamServices({
        ws: createStubWsService(async () => makeHandle(fake, {
          reused: true,
          onDiscard: () => { discarded++; },
        })),
      }),
    );
    const wsRes401 = res401.response['outbound.ws.response'];
    expect(wsRes401.ok).toBe(true);
    if (wsRes401.ok) {
      expect(wsRes401.value.kind).toBe('error-body');
      expect(wsRes401.value.head.status).toBe(401);
    }
    expect(discarded).toBe(1);
    expect(fake.connection.isOpen).toBe(false);
  });

  it('surfaces 401/429 upgrade rejections as error-body and other non-101 as WebSocketHandshakeRejectedError', async () => {
    const pipeline = buildPipeline();

    for (const status of [401, 429] as const) {
      const res = await runPipeline(
        pipeline,
        baseReq,
        stubUpstreamServices({
          ws: createStubWsService(async () => {
            throw new WebSocketUpgradeRejectedError({
              status,
              statusText: status === 401 ? 'Unauthorized' : 'Too Many Requests',
              headers: [['content-type', 'application/json']],
              body: new TextEncoder().encode('{"error":{"message":"rejected"}}'),
            });
          }),
        }),
      );
      const wsRes = res.response['outbound.ws.response'];
      expect(wsRes.ok).toBe(true);
      if (wsRes.ok) {
        expect(wsRes.value.kind).toBe('error-body');
        expect(wsRes.value.head.status).toBe(status);
      }
    }

    const res404 = await runPipeline(
      pipeline,
      baseReq,
      stubUpstreamServices({
        ws: createStubWsService(async () => {
          throw new WebSocketUpgradeRejectedError({
            status: 404,
            statusText: 'Not Found',
            headers: [],
            body: new TextEncoder().encode('not found'),
          });
        }),
      }),
    );
    const wsRes404 = res404.response['outbound.ws.response'];
    expect(wsRes404.ok).toBe(false);
    if (!wsRes404.ok) {
      expect(wsRes404.error.kind).toBe('transport');
      if (wsRes404.error.kind === 'transport') {
        expect(wsRes404.error.error).toBeInstanceOf(WebSocketHandshakeRejectedError);
        expect((wsRes404.error.error as WebSocketHandshakeRejectedError).status).toBe(404);
      }
    }
  });

  it('enforces server-advertised max message bytes before sending without closing the socket', async () => {
    const fake = createFakeWsConnection([['x-codex-websocket-max-message-bytes', '16']]);
    let discarded = 0;
    const pipeline = buildPipeline({
      resolveMaxMessageBytes: headers => {
        const entry = headers.find(([n]) => n.toLowerCase() === 'x-codex-websocket-max-message-bytes');
        return entry ? Number.parseInt(entry[1], 10) : null;
      },
    });

    const res = await runPipeline(
      pipeline,
      baseReq,
      stubUpstreamServices({
        ws: createStubWsService(async () => makeHandle(fake, {
          onDiscard: () => { discarded++; },
        })),
      }),
    );

    expect(fake.sentTexts).toHaveLength(0);
    expect(fake.connection.isOpen).toBe(true);
    expect(discarded).toBe(0);
    const wsRes = res.response['outbound.ws.response'];
    expect(wsRes.ok).toBe(true);
    if (wsRes.ok && wsRes.value.kind === 'error-body' && wsRes.value.body.kind === 'json') {
      expect(wsRes.value.head.status).toBe(400);
      expect((wsRes.value.body.value as { error: { code: string } }).error.code).toBe('websocket_message_too_large');
    }
  });

  it('classifies pre-first-event EOF on a reused socket as WebSocketStaleConnectionError and discards mid-stream incomplete turns', async () => {
    const staleFake = createFakeWsConnection();
    staleFake.endPeer({ code: 1006, reason: 'idle drop', wasClean: false });
    let staleDiscards = 0;
    const pipeline = buildPipeline();

    const staleRes = await runPipeline(
      pipeline,
      baseReq,
      stubUpstreamServices({
        ws: createStubWsService(async () => makeHandle(staleFake, {
          reused: true,
          onDiscard: () => { staleDiscards++; },
        })),
      }),
    );
    expect(staleDiscards).toBe(1);
    const staleWsRes = staleRes.response['outbound.ws.response'];
    expect(staleWsRes.ok).toBe(false);
    if (!staleWsRes.ok && staleWsRes.error.kind === 'transport') {
      expect(staleWsRes.error.error).toBeInstanceOf(WebSocketStaleConnectionError);
    }

    // Mid-stream premature EOF after `response.created` must yield a stream error and discard the socket.
    const midFake = createFakeWsConnection([], {
      onSend: () => {
        midFake.pushText(JSON.stringify({ type: 'response.created', response: { id: 'resp_mid' } }));
        midFake.endPeer({ code: 1006, reason: 'reset', wasClean: false });
      },
    });
    let midDiscards = 0;
    const streamErrors: unknown[] = [];

    await runPipeline(
      pipeline,
      baseReq,
      stubUpstreamServices({
        ws: createStubWsService(async () => makeHandle(midFake, {
          onDiscard: () => { midDiscards++; },
        })),
      }),
      {
        onResponse: async (res, host) => {
          const wsRes = res['outbound.ws.response'];
          if (wsRes.ok && wsRes.value.kind === 'ok') {
            for await (const frame of host.open(wsRes.value.messages)) {
              if (!frame.ok) streamErrors.push(frame.error);
            }
          }
        },
      },
    );
    expect(streamErrors).toHaveLength(1);
    expect(midDiscards).toBe(1);
    expect(midFake.connection.isOpen).toBe(false);
  });
});
