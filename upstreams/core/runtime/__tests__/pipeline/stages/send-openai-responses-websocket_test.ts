import { describe, expect, it } from 'vitest';

import { createAttemptRetentionController } from '../../../src/attempt-retention.ts';
import { createGracefulInterruptController } from '../../../src/graceful-interrupt.ts';
import type { HttpCaptureRequest } from '../../../src/http/types.ts';
import {
  WebSocketMessageTooLargeError,
  WebSocketStaleConnectionError,
  type OutboundWebSocketHandle,
  type UpstreamWebSocketService,
} from '../../../src/outbound-websocket.ts';
import {
  OPERATION_RESPONSE,
  protocolOpSpaces,
  UPSTREAM_OPENAI_RESPONSES_REQUEST,
  upstreamSpace,
} from '../../../src/pipeline/space.ts';
import { createSendOpenAIResponsesWebSocketStage } from '../../../src/pipeline/stages/send-openai-responses-websocket.ts';
import { runPipeline, stubUpstreamModel, stubUpstreamServices, stubUpstreamSnapshot } from '../helpers.ts';
import {
  isReplayableBody,
  readReplayableBody,
  WebSocketUpgradeRejectedError,
  type HttpHeaderLines,
  type WebSocketClientConnection,
  type WebSocketCloseInfo,
  type WebSocketMessage,
} from '@floway-dev/http';
import { compose, getHeader, required } from '@floway-dev/pipeline';
import type { OpenAIResponsesStreamEventEx } from '@floway-dev/protocols/openai-responses';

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
  let controller!: ReadableStreamDefaultController<WebSocketMessage>;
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

  const readable = new ReadableStream<WebSocketMessage>({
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
  peekState: () => null,
  activeGeneration: () => 1,
  isHttpFallbackCoolingDown: () => false,
  markHttpFallbackCooldown: () => {},
  acquire: acquireImpl,
  setState: () => {},
  clearState: () => {},
  discardActive: async () => {},
});

const makeHandle = (
  fake: FakeWsController,
  overrides: { readonly reused?: boolean; readonly onDiscard?: () => void } = {},
): OutboundWebSocketHandle => ({
  connection: fake.connection,
  reused: overrides.reused ?? false,
  discard: async reason => {
    overrides.onDiscard?.();
    await fake.connection.abort(reason);
  },
});

const buildPipeline = (
  overrides: Partial<Parameters<typeof createSendOpenAIResponsesWebSocketStage<Record<never, never>>>[0]> = {},
) =>
  compose({
    name: 'test:send-openai-responses-websocket',
    spaces: [upstreamSpace, protocolOpSpaces.openaiResponses],
    request: {
      ...UPSTREAM_OPENAI_RESPONSES_REQUEST,
      'outbound.http.headers': required,
      'outbound.ws.connectionKey': required,
    },
    response: OPERATION_RESPONSE,
    stages: [
      createSendOpenAIResponsesWebSocketStage({
        build: ({ headers, model, payload }) => ({
          url: 'wss://api.example.com/v1/responses',
          headers,
          message: { type: 'response.create', model: model.upstreamModelId, ...payload },
        }),
        ...overrides,
      }),
    ],
  });

const baseReq = {
  upstream: stubUpstreamSnapshot({ id: 'up_1', version: 1 }),
  model: stubUpstreamModel({ upstreamModelId: 'gpt-5' }),
  action: 'generate' as const,
  payload: { input: [] },
  'outbound.http.headers': [['Authorization', 'Bearer sk-1']] as const,
  'outbound.ws.connectionKey': JSON.stringify(['up_1', 1, 'scope-1']),
};

describe('createSendOpenAIResponsesWebSocketStage', () => {
  it('decodes OpenAI Responses events in a single JSON pass, filters control events, preserves first-turn handshake headers only once, captures traffic, and keeps socket open after terminal', async () => {
    const fake = createFakeWsConnection([
      ['Upgrade', 'websocket'],
      ['Connection', 'Upgrade'],
      ['x-codex-primary-used-percent', '15'],
    ]);
    const controlEvents: string[] = [];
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
      onDiscard: () => { discarded++; },
    }));

    const runTurn = async () => {
      const events: OpenAIResponsesStreamEventEx[] = [];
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
            if (res.response.ok) {
              for await (const item of host.open(res.response.value.body)) {
                if (item.ok) events.push(item.value);
              }
            }
          },
        },
      );
      return { result, events };
    };

    fake.pushText(JSON.stringify({ type: 'codex.rate_limits', rate_limits: {} }));
    fake.pushText(JSON.stringify({ type: 'ping' }));
    fake.pushText(JSON.stringify({ type: 'response.created', response: { id: 'resp_1', object: 'response', model: 'gpt-5', status: 'in_progress', output: [], error: null, incomplete_details: null } }));
    fake.pushText(JSON.stringify({ type: 'response.completed', response: { id: 'resp_1', object: 'response', model: 'gpt-5', status: 'completed', output: [], error: null, incomplete_details: null } }));
    const turn1 = await runTurn();

    expect(turn1.result.response['outbound.dialStartedAt']).toBeTypeOf('number');
    expect(turn1.result.response.response.ok).toBe(true);
    if (turn1.result.response.response.ok) {
      const head = turn1.result.response.response.value.head;
      expect(getHeader(head.headers, 'x-codex-primary-used-percent')).toBe('15');
      expect(getHeader(head.headers, 'upgrade')).toBeUndefined();
    }
    expect(turn1.events.map(e => e.type)).toEqual(['response.created', 'response.in_progress', 'response.completed']);
    expect(turn1.events.map(e => e.sequence_number)).toEqual([0, 1, 2]);
    expect(controlEvents).toEqual(['codex.rate_limits']);
    expect(fake.connection.isOpen).toBe(true);
    expect(discarded).toBe(0);
    expect(captured).toHaveLength(1);
    expect(captured[0]!.method).toBe('WS');
    expect(finishedCapture).toBe(1);

    reused = true;
    fake.pushText(JSON.stringify({ type: 'response.completed', response: { id: 'resp_2', object: 'response', model: 'gpt-5', status: 'completed', output: [], error: null, incomplete_details: null } }));
    const turn2 = await runTurn();
    if (turn2.result.response.response.ok) {
      const head = turn2.result.response.response.value.head;
      expect(getHeader(head.headers, 'x-codex-primary-used-percent')).toBeUndefined();
    }
    expect(turn2.events.map(e => e.type)).toContain('response.completed');
    expect(fake.connection.isOpen).toBe(true);
    expect(discarded).toBe(0);
  });

  it('surfaces pre-stream wrapped error after control events as protocol error, keeping socket open for non-401 and discarding on 401', async () => {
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

    const opRes = res.response.response;
    expect(opRes.ok).toBe(false);
    if (!opRes.ok && (opRes.error.kind === 'protocol' || opRes.error.kind === 'raw')) {
      expect(opRes.error.head.status).toBe(429);
      expect(getHeader(opRes.error.head.headers, 'retry-after')).toBe('12');
    }
    expect(fake.connection.isOpen).toBe(true);
    expect(discarded).toBe(0);

    const rawFrameText = JSON.stringify({
      type: 'error',
      status: 400,
      error: { code: 'nonstandard_no_message' },
    });
    const rawCapturedChunks: string[] = [];
    fake.pushText(rawFrameText);
    const resRaw = await runPipeline(
      pipeline,
      baseReq,
      stubUpstreamServices({
        ws: createStubWsService(async () => makeHandle(fake, {
          reused: true,
          onDiscard: () => { discarded++; },
        })),
        http: {
          fetcher: () => { throw new Error('unused'); },
          capture: () => ({
            recordResponse: () => {},
            recordChunk: chunk => { rawCapturedChunks.push(new TextDecoder().decode(chunk)); },
            finish: () => {},
            cancel: () => {},
            fail: () => {},
          }),
        },
      }),
    );
    const opResRaw = resRaw.response.response;
    expect(opResRaw.ok).toBe(false);
    if (!opResRaw.ok) {
      expect(opResRaw.error.kind).toBe('raw');
      if (opResRaw.error.kind === 'raw') {
        expect(opResRaw.error.head.status).toBe(400);
        expect(opResRaw.error.body).toEqual({ kind: 'json', value: JSON.parse(rawFrameText) });
      }
    }
    expect(rawCapturedChunks).toEqual([rawFrameText]);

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
    const opRes401 = res401.response.response;
    expect(opRes401.ok).toBe(false);
    if (!opRes401.ok && (opRes401.error.kind === 'protocol' || opRes401.error.kind === 'raw')) {
      expect(opRes401.error.head.status).toBe(401);
    }
    expect(discarded).toBe(1);
    expect(fake.connection.isOpen).toBe(false);
  });

  it('surfaces 401/429 upgrade rejections as protocol/raw errors and other non-101 as WebSocketUpgradeRejectedError', async () => {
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
      const opRes = res.response.response;
      expect(opRes.ok).toBe(false);
      if (!opRes.ok) {
        expect(opRes.error.kind === 'protocol' || opRes.error.kind === 'raw').toBe(true);
        if (opRes.error.kind === 'protocol' || opRes.error.kind === 'raw') {
          expect(opRes.error.head.status).toBe(status);
        }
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
    const opRes404 = res404.response.response;
    expect(opRes404.ok).toBe(false);
    if (!opRes404.ok) {
      expect(opRes404.error.kind).toBe('transport');
      if (opRes404.error.kind === 'transport') {
        expect(opRes404.error.error).toBeInstanceOf(WebSocketUpgradeRejectedError);
        expect((opRes404.error.error as WebSocketUpgradeRejectedError).status).toBe(404);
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
    const opRes = res.response.response;
    expect(opRes.ok).toBe(false);
    if (!opRes.ok) {
      expect(opRes.error.kind).toBe('transport');
      if (opRes.error.kind === 'transport') {
        expect(opRes.error.error).toBeInstanceOf(WebSocketMessageTooLargeError);
      }
    }
  });

  it('emits mid-stream error frames, ends the turn immediately, and discards the socket', async () => {
    const fake = createFakeWsConnection([], {
      onSend: () => {
        fake.pushText(JSON.stringify({
          type: 'response.created',
          response: { id: 'resp_err', object: 'response', model: 'gpt-5', status: 'in_progress', output: [], error: null, incomplete_details: null },
        }));
        fake.pushText(JSON.stringify({
          type: 'error',
          code: 'server_error',
          message: 'mid-stream failure',
        }));
      },
    });
    let discarded = 0;
    const events: OpenAIResponsesStreamEventEx[] = [];
    await runPipeline(
      buildPipeline(),
      baseReq,
      stubUpstreamServices({
        ws: createStubWsService(async () => makeHandle(fake, { onDiscard: () => { discarded++; } })),
      }),
      {
        onResponse: async (res, host) => {
          if (!res.response.ok) return;
          for await (const item of host.open(res.response.value.body)) {
            if (item.ok) events.push(item.value);
          }
        },
      },
    );
    expect(events.map(e => e.type)).toEqual(['response.created', 'error']);
    expect(discarded).toBe(1);
    expect(fake.connection.isOpen).toBe(false);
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
    const staleOpRes = staleRes.response.response;
    expect(staleOpRes.ok).toBe(false);
    if (!staleOpRes.ok && staleOpRes.error.kind === 'transport') {
      expect(staleOpRes.error.error).toBeInstanceOf(WebSocketStaleConnectionError);
    }

    const midFake = createFakeWsConnection([], {
      onSend: () => {
        midFake.pushText(JSON.stringify({ type: 'response.created', response: { id: 'resp_mid', object: 'response', model: 'gpt-5', status: 'in_progress', output: [], error: null, incomplete_details: null } }));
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
          if (res.response.ok) {
            for await (const item of host.open(res.response.value.body)) {
              if (!item.ok) streamErrors.push(item.error);
            }
          }
        },
      },
    );
    expect(streamErrors).toHaveLength(1);
    expect(midDiscards).toBe(1);
    expect(midFake.connection.isOpen).toBe(false);
  });

  it('forwards response.interrupt when supportsGracefulInterrupt is true, consumes ack, and keeps socket open after response.incomplete', async () => {
    const disabledFake = createFakeWsConnection();
    const disabledController = createGracefulInterruptController();
    disabledFake.pushText(JSON.stringify({ type: 'response.created', response: { id: 'resp_no_int', object: 'response', model: 'gpt-5', status: 'in_progress', output: [], error: null, incomplete_details: null } }));
    disabledFake.pushText(JSON.stringify({ type: 'response.completed', response: { id: 'resp_no_int', object: 'response', model: 'gpt-5', status: 'completed', output: [], error: null, incomplete_details: null } }));
    let disabledClaimed: boolean | null = null;
    await runPipeline(
      buildPipeline({ supportsGracefulInterrupt: false }),
      baseReq,
      stubUpstreamServices({
        ws: createStubWsService(async () => makeHandle(disabledFake)),
        gracefulInterrupt: disabledController.control,
      }),
      {
        onResponse: async (res, host) => {
          if (!res.response.ok) return;
          for await (const item of host.open(res.response.value.body)) {
            if (item.ok && item.value.type === 'response.created') {
              disabledClaimed = disabledController.trigger({ onAccepted: () => {}, onRejected: () => {} });
            }
          }
        },
      },
    );
    expect(disabledClaimed).toBe(false);
    expect(disabledFake.sentTexts).toHaveLength(1);

    let discarded = 0;
    const fake = createFakeWsConnection([], {
      onSend: text => {
        const msg = JSON.parse(text) as { type: string; response_id?: string };
        if (msg.type === 'response.create') {
          fake.pushText(JSON.stringify({
            type: 'response.created',
            response: { id: 'resp_up_int_1', object: 'response', model: 'gpt-5', status: 'in_progress', output: [], error: null, incomplete_details: null },
          }));
          fake.pushText(JSON.stringify({
            type: 'response.output_item.added',
            output_index: 0,
            item: { type: 'message', id: 'msg_partial', role: 'assistant', status: 'in_progress', content: [] },
          }));
        } else if (msg.type === 'response.interrupt') {
          fake.pushText(JSON.stringify({
            type: 'response.interrupt.accepted',
            response_id: msg.response_id,
          }));
          fake.pushText(JSON.stringify({
            type: 'response.output_item.interrupted',
            response_id: msg.response_id,
            item_id: 'msg_partial',
            output_index: 0,
          }));
          fake.pushText(JSON.stringify({
            type: 'response.incomplete',
            response: {
              id: msg.response_id,
              object: 'response',
              model: 'gpt-5',
              status: 'incomplete',
              output: [],
              error: null,
              incomplete_details: { reason: 'interrupted' },
              usage: { input_tokens: 15, output_tokens: 6, total_tokens: 21 },
            },
          }));
        }
      },
    });
    const controller = createGracefulInterruptController();
    let accepted = 0;
    let rejected = 0;
    const events: OpenAIResponsesStreamEventEx[] = [];

    await runPipeline(
      buildPipeline({ supportsGracefulInterrupt: true }),
      baseReq,
      stubUpstreamServices({
        ws: createStubWsService(async () => makeHandle(fake, { onDiscard: () => { discarded++; } })),
        gracefulInterrupt: controller.control,
      }),
      {
        onResponse: async (res, host) => {
          if (!res.response.ok) return;
          for await (const item of host.open(res.response.value.body)) {
            if (!item.ok) continue;
            events.push(item.value);
            if (item.value.type === 'response.output_item.added') {
              const claimed = controller.trigger({
                onAccepted: () => { accepted++; },
                onRejected: () => { rejected++; },
              });
              expect(claimed).toBe(true);
            }
          }
        },
      },
    );

    expect(accepted).toBe(1);
    expect(rejected).toBe(0);
    expect(fake.sentTexts).toHaveLength(2);
    expect(JSON.parse(fake.sentTexts[1]!)).toEqual({
      type: 'response.interrupt',
      response_id: 'resp_up_int_1',
      mode: 'discard_partial_items',
    });
    expect(events.map(e => e.type)).toEqual([
      'response.created',
      'response.output_item.added',
      'response.output_item.interrupted',
      'response.incomplete',
    ]);
    expect(discarded).toBe(0);
    expect(fake.connection.isOpen).toBe(true);
  });

  it('rejects on response.interrupt.failed and discards the socket when a terminal event races ahead of interrupt acknowledgement', async () => {
    let failDiscards = 0;
    const failFake = createFakeWsConnection([], {
      onSend: text => {
        const msg = JSON.parse(text) as { type: string; response_id?: string };
        if (msg.type === 'response.create') {
          failFake.pushText(JSON.stringify({
            type: 'response.created',
            response: { id: 'resp_fail_ack', object: 'response', model: 'gpt-5', status: 'in_progress', output: [], error: null, incomplete_details: null },
          }));
          failFake.pushText(JSON.stringify({
            type: 'response.output_item.added',
            output_index: 0,
            item: { type: 'message', id: 'msg_1', role: 'assistant', status: 'in_progress', content: [] },
          }));
        } else if (msg.type === 'response.interrupt') {
          failFake.pushText(JSON.stringify({
            type: 'response.interrupt.failed',
            response_id: msg.response_id,
          }));
        }
      },
    });
    const failController = createGracefulInterruptController();
    let rejected = 0;
    const failAbort = new AbortController();

    await runPipeline(
      buildPipeline({ supportsGracefulInterrupt: true }),
      baseReq,
      stubUpstreamServices({
        ws: createStubWsService(async () => makeHandle(failFake, { onDiscard: () => { failDiscards++; } })),
        gracefulInterrupt: failController.control,
      }),
      {
        signal: failAbort.signal,
        onResponse: async (res, host) => {
          if (!res.response.ok) return;
          for await (const item of host.open(res.response.value.body)) {
            if (!item.ok) break;
            if (item.value.type === 'response.output_item.added') {
              failController.trigger({
                onAccepted: () => {},
                onRejected: () => {
                  rejected++;
                  failAbort.abort('escalated');
                },
              });
            }
          }
        },
      },
    );
    expect(rejected).toBe(1);
    expect(failDiscards).toBeGreaterThanOrEqual(1);
    expect(failFake.connection.isOpen).toBe(false);

    let raceDiscards = 0;
    const raceFake = createFakeWsConnection([], {
      onSend: text => {
        const msg = JSON.parse(text) as { type: string; response_id?: string };
        if (msg.type === 'response.create') {
          raceFake.pushText(JSON.stringify({
            type: 'response.created',
            response: { id: 'resp_race', object: 'response', model: 'gpt-5', status: 'in_progress', output: [], error: null, incomplete_details: null },
          }));
          raceFake.pushText(JSON.stringify({
            type: 'response.output_item.added',
            output_index: 0,
            item: { type: 'message', id: 'msg_race', role: 'assistant', status: 'in_progress', content: [] },
          }));
        } else if (msg.type === 'response.interrupt') {
          raceFake.pushText(JSON.stringify({
            type: 'response.completed',
            response: { id: 'resp_race', object: 'response', model: 'gpt-5', status: 'completed', output: [], error: null, incomplete_details: null },
          }));
        }
      },
    });
    const raceController = createGracefulInterruptController();
    const raceEvents: OpenAIResponsesStreamEventEx[] = [];
    await runPipeline(
      buildPipeline({ supportsGracefulInterrupt: true }),
      baseReq,
      stubUpstreamServices({
        ws: createStubWsService(async () => makeHandle(raceFake, { onDiscard: () => { raceDiscards++; } })),
        gracefulInterrupt: raceController.control,
      }),
      {
        onResponse: async (res, host) => {
          if (!res.response.ok) return;
          for await (const item of host.open(res.response.value.body)) {
            if (!item.ok) continue;
            raceEvents.push(item.value);
            if (item.value.type === 'response.output_item.added') {
              raceController.trigger({ onAccepted: () => {}, onRejected: () => {} });
            }
          }
        },
      },
    );
    expect(raceEvents.map(e => e.type)).toContain('response.completed');
    expect(raceDiscards).toBe(1);
    expect(raceFake.connection.isOpen).toBe(false);
  });

  it('preserves transport error classification on pre-first-event EOF during a retained disconnect before disarming', async () => {
    const clientAbort = new AbortController();
    const retention = createAttemptRetentionController({
      scopeSignal: clientAbort.signal,
      clientSignal: clientAbort.signal,
      drainTimeoutMs: 10_000,
    });
    const fake = createFakeWsConnection([], {
      onSend: () => {
        clientAbort.abort(new Error('client disconnected after send'));
        fake.endPeer({ code: 1006, reason: 'unexpected eof', wasClean: false });
      },
    });

    const res = await runPipeline(
      buildPipeline(),
      baseReq,
      stubUpstreamServices({
        ws: createStubWsService(async () => makeHandle(fake)),
        attemptRetention: retention.control,
      }),
      { signal: retention.signal },
    );
    retention.dispose();

    const outcome = res.response.response;
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.kind).toBe('transport');
    }
    expect(retention.signal.aborted).toBe(true);
  });
});
