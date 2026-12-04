import type { Context } from 'hono';

import {
  analyzeOpenAIResponsesAffinity,
  openaiResponsesAffinityEgressStage,
} from './affinity-egress.ts';
import { OPENAI_RESPONSES_KEEP_ALIVE_INTERVAL_MS } from './encode-http.ts';
import {
  isAbortedUpstreamStreamError,
  openaiResponsesBodySpace,
  openaiResponsesMissingModelError,
  openaiResponsesRoutingUnavailableError,
  openaiResponsesTarget,
  openaiResponsesUnsupportedModelError,
  openaiResponsesWebSocketSpace,
  upstreamStreamErrorToError,
  type OpenAIResponsesWebSocketDelivery,
} from './facts.ts';
import {
  createOpenAIResponsesResponseId,
  OPENAI_RESPONSES_REASONING_INCLUDED_HEADER,
  OPENAI_RESPONSES_REASONING_INCLUDED_VALUE,
} from './lib/items.ts';
import { completeResponseResource } from './lib/response-resource.ts';
import {
  createOpenAIResponsesWsSession,
  registerOpenAIResponsesWsSession,
  unregisterOpenAIResponsesWsSession,
  type OpenAIResponsesWsSession,
} from './lib/session-store.ts';
import { answerWebSocketWarmupStage, serializeStreamItemsStage } from './shape.ts';
import { openaiResponsesWebSocketSessionStage } from './stages/session.ts';
import { DumpAccumulator } from '../../../../dump/accumulator.ts';
import { apiKeyFromContext, type AuthedContext } from '../../../../middleware/auth.ts';
import type { ApiKey, Repo, User } from '../../../../repo/types.ts';
import { backgroundSchedulerFromContext } from '../../../../runtime/background.ts';
import { getRuntimeLocation } from '../../../../runtime/runtime-info.ts';
import { protocolErrorHeaders, protocolErrorStatus } from '../../common/errors.ts';
import type { GatewayAuth, GatewayServices, PipelineRuntimeBindings } from '../../common/facts.ts';
import { createFailoverStage } from '../../common/failover.ts';
import { stripFlowayAuthHeaders } from '../../common/http-host.ts';
import { createResolveCandidatesStage } from '../../common/resolve-candidates.ts';
import {
  createGatewayServices,
  resolveDefaultPipelineBindings,
  type CreateGatewayServicesOptions,
} from '../../common/services.ts';
import type { ChatBodyPipeline } from '../common/facts.ts';
import { createResolveAffinityStage } from '../common/resolve-affinity.ts';
import {
  asEntry,
  createHostScope,
  getHeader,
  optional,
  required,
  unwrapSecret,
  type Entry,
  type HttpHeaders,
  type LogSink,
  type Result,
} from '@floway-dev/pipeline';
import type { BackgroundScheduler } from '@floway-dev/platform';
import { eventFrame, isJsonMediaType } from '@floway-dev/protocols/common';
import {
  canonicalizeOpenAIResponsesPayload,
  isOpenAIResponsesTerminalEvent,
  OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE,
  type CanonicalOpenAIResponsesPayload,
  type ClientOpenAIResponsesStreamEvent,
  type OpenAIResponsesOutputItemEx,
  type OpenAIResponsesRequestPayloadEx,
  type OpenAIResponsesResultEx,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import {
  headersFromWebHeaders,
  internalDebugErrorFields,
  toInternalDebugError,
  type HttpResponseFact,
  type UpstreamOutcome,
  type UpstreamStreamError,
} from '@floway-dev/upstream';

interface WorkerWebSocket extends WebSocket {
  accept(): void;
}

export interface OpenAIResponsesWebSocketSocket {
  readonly readyState: number;
  send(data: string): void;
}

export interface OpenAIResponsesWebSocketHandlers {
  onMessage(event: { readonly data: unknown }, socket: OpenAIResponsesWebSocketSocket): void;
  onClose(event: unknown, socket: OpenAIResponsesWebSocketSocket): void;
  onError(event: unknown, socket: OpenAIResponsesWebSocketSocket): void;
}

export type OpenAIResponsesWebSocketUpgradeResolver = (
  c: Context,
  events: OpenAIResponsesWebSocketHandlers,
) => Response | Promise<Response>;

// https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/src/specifications/2026-04-24.mdx#L758-L765
// https://github.com/openai/openai-node/blob/d77cf24d9f3885739c6cba76bc009abf0ab97428/src/resources/responses/ws-base.ts#L346-L371
export const KEEP_ALIVE_EVENT_TYPE = 'floway:keep_alive';
export const INTERRUPT_UPSTREAM_ABORT_WARNING_MS = 5_000;

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder();

let _openaiResponsesWebSocketUpgradeResolver: OpenAIResponsesWebSocketUpgradeResolver | null = null;

export const initOpenAIResponsesWebSocketUpgradeResolver = (
  resolver: OpenAIResponsesWebSocketUpgradeResolver | null,
): void => {
  _openaiResponsesWebSocketUpgradeResolver = resolver;
};

declare const WebSocketPair: {
  new(): {
    0: WorkerWebSocket;
    1: WorkerWebSocket;
  };
};

export interface OpenAIResponsesWebSocketEntryInput {
  'http.headers': HttpHeaders;
  modelId: string;
  payload: CanonicalOpenAIResponsesPayload;
  delivery: OpenAIResponsesWebSocketDelivery;
  'ws.responseId'?: string;
  'ws.sessionId'?: string;
  'ws.warmup'?: boolean;
}

export interface OpenAIResponsesWebSocketEntryOutput {
  http: HttpResponseFact | null;
  outcome: UpstreamOutcome<'openaiResponses'>;
}

export type OpenAIResponsesWebSocketEntry = Entry<
  OpenAIResponsesWebSocketEntryInput,
  OpenAIResponsesWebSocketEntryOutput,
  GatewayServices
>;

const wsEnterBodyStage = openaiResponsesWebSocketSpace.defineStage({
  name: 'openai-responses:ws-enter-body',
  request: {
    needs: {
      'http.headers': required,
      candidate: required,
      upstream: required,
      model: required,
      payload: required,
      delivery: required,
      modelId: required,
      attemptTarget: required,
      'ws.responseId': optional,
      'ws.sessionId': optional,
      'ws.warmup': optional,
    },
  },
  into: {
    body: {
      target: openaiResponsesBodySpace,
      request: {
        consumes: ['delivery', 'modelId', 'attemptTarget', 'ws.responseId', 'ws.sessionId', 'ws.warmup'],
      },
      response: {
        needs: { http: required, outcome: required },
      },
    },
  },
  execute: async (facts, scope) => {
    const {
      delivery: _delivery,
      modelId: _modelId,
      attemptTarget: _attemptTarget,
      'ws.responseId': _responseId,
      'ws.sessionId': _sessionId,
      'ws.warmup': _warmup,
      ...bodyFacts
    } = facts;
    return await scope.into.body(bodyFacts);
  },
});

export const createOpenAIResponsesWebSocketEntry = (
  body: ChatBodyPipeline<'openaiResponses'>,
): OpenAIResponsesWebSocketEntry => {
  const pipeline = openaiResponsesWebSocketSpace.compose({
    entry: {
      'http.headers': required,
      modelId: required,
      payload: required,
      delivery: required,
      'ws.responseId': optional,
      'ws.sessionId': optional,
      'ws.warmup': optional,
    },
    exit: {
      http: required,
      outcome: required,
    },
    stages: [
      openaiResponsesWebSocketSessionStage,
      createResolveCandidatesStage<'openaiResponses'>({
        name: 'openai-responses:ws-resolve-candidates',
        kind: 'chat',
        supports: candidate => openaiResponsesTarget.canServe(candidate.model.endpoints),
        missingModelError: openaiResponsesMissingModelError,
        unsupportedModelError: openaiResponsesUnsupportedModelError,
      }),
      createResolveAffinityStage<'openaiResponses'>({
        name: 'openai-responses:ws-resolve-affinity',
        analyze: async (payload, scope) =>
          await analyzeOpenAIResponsesAffinity(payload, scope.services.affinityCodec),
        pickTargetApi: endpoints => openaiResponsesTarget.pick(endpoints),
        routingUnavailableError: openaiResponsesRoutingUnavailableError,
      }),
      createFailoverStage<'openaiResponses'>({
        name: 'openai-responses:ws-failover',
        source: 'attemptTargets',
      }),
      openaiResponsesAffinityEgressStage,
      serializeStreamItemsStage,
      answerWebSocketWarmupStage,
    ],
    ending: wsEnterBodyStage,
    targets: { body },
  });

  return asEntry(pipeline);
};

// https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/src/specifications/2026-04-24.mdx#L99-L115
type OpenAIResponsesWebSocketClientEvent = Partial<OpenAIResponsesRequestPayloadEx> & {
  type: string;
  event_id?: string;
  response_id?: string;
  mode?: string;
  response?: Partial<OpenAIResponsesRequestPayloadEx>;
  [key: string]: unknown;
};

interface ActiveOpenAIResponsesWebSocketTurn {
  readonly responseId: string;
  readonly abortController: AbortController;
  created: boolean;
  interrupted: boolean;
  terminal: boolean;
  interruptWaitWarning?: ReturnType<typeof setTimeout> | undefined;
  requestInterrupt?: ((eventId: string | undefined) => void) | undefined;
}

class WebSocketClientMessageError extends Error {}

const wsDataToBytes = (data: unknown): Uint8Array => {
  if (typeof data === 'string') return UTF8_ENCODER.encode(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  throw new WebSocketClientMessageError(`Unsupported WebSocket message data: ${typeof data}`);
};

const validateClientMessage = (parsed: unknown): OpenAIResponsesWebSocketClientEvent => {
  if (!parsed || typeof parsed !== 'object' || typeof (parsed as { type?: unknown }).type !== 'string') {
    throw new WebSocketClientMessageError('WebSocket message must be a JSON object with a string type.');
  }
  return parsed as OpenAIResponsesWebSocketClientEvent;
};

const parseControlMessage = (data: unknown): OpenAIResponsesWebSocketClientEvent | undefined => {
  try {
    const parsed = JSON.parse(UTF8_DECODER.decode(wsDataToBytes(data))) as unknown;
    if (!parsed || typeof parsed !== 'object' || typeof (parsed as { type?: unknown }).type !== 'string') {
      return undefined;
    }
    if ((parsed as { type: string }).type !== 'response.interrupt') return undefined;
    return parsed as OpenAIResponsesWebSocketClientEvent;
  } catch {
    return undefined;
  }
};

const reauthenticateApiKey = async (
  c: AuthedContext,
  repo: Repo,
  rawKey: string,
): Promise<{ readonly apiKey: ApiKey; readonly user: User } | null> => {
  const apiKey = await repo.apiKeys.findByRawKey(rawKey);
  if (!apiKey) return null;
  const user = await repo.users.getById(apiKey.userId);
  if (!user) return null;
  c.set('apiKey', apiKey);
  c.set('user', user);
  return { apiKey, user };
};

const webHeaderPairs = (headers: Headers): Array<[string, string]> => {
  const pairs: Array<[string, string]> = [];
  headers.forEach((value, name) => { pairs.push([name, value]); });
  return pairs;
};

const parseMaybeJson = (body: Uint8Array | null, headers: HttpHeaders): unknown => {
  const text = body === null ? '' : UTF8_DECODER.decode(body);
  const rawContentType = getHeader(headers, 'content-type');
  const contentType = rawContentType === undefined ? null : unwrapSecret(rawContentType);
  if (contentType === null || !isJsonMediaType(contentType)) return { message: text };
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return { message: text };
  }
};

const serverErrorEnvelope = (error: unknown): Record<string, unknown> => {
  const debug = toInternalDebugError(error);
  return {
    type: debug.type,
    code: debug.type,
    message: debug.message,
    provider_specific_fields: internalDebugErrorFields(debug),
  };
};

const normalizeErrorBody = (body: unknown, status: number): Record<string, unknown> => {
  const source = body && typeof body === 'object' && 'error' in body && typeof (body as { error?: unknown }).error === 'object'
    ? (body as { error: Record<string, unknown> }).error
    : body && typeof body === 'object'
      ? (body as Record<string, unknown>)
      : {};
  const type = typeof source.type === 'string'
    ? source.type
    : status >= 500 ? 'server_error' : 'invalid_request_error';
  const message = typeof source.message === 'string'
    ? source.message
    : `OpenAI Responses request failed with status ${status}.`;
  return {
    ...source,
    type,
    code: typeof source.code === 'string' ? source.code : type,
    message,
  };
};

const sendJson = (
  socket: OpenAIResponsesWebSocketSocket,
  value: unknown,
  eventId?: string,
  dump?: DumpAccumulator | null,
): boolean => {
  if (socket.readyState !== 1) return false;
  const payload = eventId === undefined || !value || typeof value !== 'object'
    ? value
    : { ...value, event_id: eventId };
  let text: string;
  try {
    text = JSON.stringify(payload);
    socket.send(text);
  } catch {
    return false;
  }
  dump?.recordSentPayloadBytes(UTF8_ENCODER.encode(text).byteLength);
  return true;
};

// https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/src/specifications/2026-04-24.mdx#L166
// https://github.com/openai/codex/blob/rust-v0.169.0/codex-rs/codex-api/src/endpoint/responses_websocket.rs#L756-L768
const sendError = (
  socket: OpenAIResponsesWebSocketSocket,
  status: number,
  error: Record<string, unknown>,
  eventId?: string,
  dump?: DumpAccumulator | null,
  retryAfter?: string,
): void => {
  const headers = retryAfter === undefined ? undefined : { 'retry-after': retryAfter };
  sendJson(socket, { type: 'error', status, error, headers }, eventId, dump);
};

interface DownstreamSequence {
  renumber(event: ClientOpenAIResponsesStreamEvent): ClientOpenAIResponsesStreamEvent;
  take(): number;
}

// https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/src/specifications/2026-04-24.mdx#L117
// https://github.com/openai/openai-python/blob/3844843c277f42b0b18beaa58152cfda61df524a/src/openai/lib/streaming/responses/_responses.py#L59
const createDownstreamSequence = (): DownstreamSequence => {
  let shift = 0;
  let next = 0;
  return {
    renumber: event => {
      if (event.sequence_number === undefined) return event;
      const sequenceNumber = event.sequence_number + shift;
      next = sequenceNumber + 1;
      return { ...event, sequence_number: sequenceNumber };
    },
    take: () => {
      shift += 1;
      const taken = next;
      next += 1;
      return taken;
    },
  };
};

type WsCursorStep = Result<OpenAIResponsesStreamEventEx, UpstreamStreamError>;
type WsFrameRaceResult =
  | { readonly type: 'frame'; readonly result: IteratorResult<WsCursorStep, void> }
  | { readonly type: 'next-error'; readonly error: unknown }
  | { readonly type: 'keep-alive' };

const pendingWsFrameResult = (
  pendingNext: Promise<IteratorResult<WsCursorStep, void>>,
): Promise<WsFrameRaceResult> =>
  pendingNext.then(
    (result): WsFrameRaceResult => ({ type: 'frame', result }),
    (error): WsFrameRaceResult => ({ type: 'next-error', error }),
  );

const nextFrameOrKeepAlive = async (
  pendingFrame: Promise<WsFrameRaceResult>,
  intervalMs: number,
): Promise<WsFrameRaceResult> => {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const keepAlive = new Promise<WsFrameRaceResult>(resolve => {
    timeoutId = setTimeout(() => resolve({ type: 'keep-alive' }), intervalMs);
  });
  try {
    return await Promise.race([pendingFrame, keepAlive]);
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
  }
};

export interface OpenAIResponsesWebSocketHandlerDeps {
  readonly entry: OpenAIResponsesWebSocketEntry;
  readonly resolveBindings?: (c: AuthedContext) => PipelineRuntimeBindings;
  readonly waitUntil?: (c: AuthedContext) => BackgroundScheduler;
  readonly log?: LogSink;
  readonly serviceOverrides?: (c: AuthedContext) => Partial<CreateGatewayServicesOptions>;
  readonly keepAliveIntervalMs?: number;
}

export const createOpenAIResponsesWebSocketHandler = (
  deps: OpenAIResponsesWebSocketHandlerDeps,
): ((c: AuthedContext) => Promise<Response>) => {
  const keepAliveIntervalMs = deps.keepAliveIntervalMs ?? OPENAI_RESPONSES_KEEP_ALIVE_INTERVAL_MS;

  const handleInterruptMessage = async (
    message: OpenAIResponsesWebSocketClientEvent,
    socket: OpenAIResponsesWebSocketSocket,
    activeTurn: ActiveOpenAIResponsesWebSocketTurn | undefined,
    terminalResponseIds: ReadonlySet<string>,
    c: AuthedContext,
    repo: Repo,
    authenticatedRawKey: string,
  ): Promise<void> => {
    const eventId = typeof message.event_id === 'string' ? message.event_id : undefined;
    if ((await reauthenticateApiKey(c, repo, authenticatedRawKey)) === null) {
      sendError(socket, 401, {
        type: 'authentication_error',
        code: 'invalid_api_key',
        message: 'Invalid API key.',
      }, eventId);
      return;
    }
    if (
      typeof message.response_id !== 'string'
      || message.response_id.length === 0
      || message.mode !== 'discard_partial_items'
    ) {
      sendError(socket, 400, {
        type: 'invalid_request_error',
        code: 'invalid_request_error',
        message: "response.interrupt requires response_id and mode='discard_partial_items'.",
      }, eventId);
      return;
    }
    if (terminalResponseIds.has(message.response_id)) return;
    if (activeTurn?.responseId === message.response_id && (activeTurn.interrupted || activeTurn.terminal)) return;
    if (
      activeTurn === undefined
      || activeTurn.responseId !== message.response_id
      || !activeTurn.created
      || activeTurn.requestInterrupt === undefined
    ) {
      sendError(socket, 400, {
        type: 'invalid_request_error',
        code: 'response_not_found',
        message: 'The response to interrupt is not active on this connection.',
      }, eventId);
      return;
    }
    activeTurn.requestInterrupt(eventId);
  };

  const handleClientMessage = async (args: {
    readonly c: AuthedContext;
    readonly bindings: PipelineRuntimeBindings;
    readonly socket: OpenAIResponsesWebSocketSocket;
    readonly session: OpenAIResponsesWsSession;
    readonly wsSessionId: string;
    readonly data: unknown;
    readonly authenticatedRawKey: string;
    readonly turn: ActiveOpenAIResponsesWebSocketTurn;
    readonly isClosed: () => boolean;
    readonly sessionScheduler: BackgroundScheduler;
  }): Promise<void> => {
    const {
      c,
      bindings,
      socket,
      session,
      wsSessionId,
      data,
      authenticatedRawKey,
      turn,
      isClosed,
      sessionScheduler,
    } = args;

    const signal = turn.abortController.signal;
    let eventId: string | undefined;
    let dump: DumpAccumulator | null = null;
    let apiKeyId: string | undefined;
    let previousResponseId: string | undefined;

    const evictPreviousSnapshot = (): void => {
      if (apiKeyId === undefined || previousResponseId === undefined) return;
      session.evictSnapshot(apiKeyId, previousResponseId);
    };

    const failTurn = (status: number, error: Record<string, unknown>, retryAfter?: string): void => {
      evictPreviousSnapshot();
      sendError(socket, status, error, eventId, dump, retryAfter);
    };

    try {
      const requestBytes = wsDataToBytes(data);
      const authed = await reauthenticateApiKey(c, bindings.repo, authenticatedRawKey);
      if (authed === null) {
        failTurn(401, {
          type: 'authentication_error',
          code: 'invalid_api_key',
          message: 'Invalid API key.',
        });
        return;
      }

      const { apiKey, user } = authed;
      apiKeyId = apiKey.id;

      let parsed: unknown;
      try {
        parsed = JSON.parse(UTF8_DECODER.decode(requestBytes)) as unknown;
      } catch (cause) {
        throw new WebSocketClientMessageError(
          `WebSocket message must be valid JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
        );
      }

      eventId = parsed && typeof parsed === 'object' && typeof (parsed as { event_id?: unknown }).event_id === 'string'
        ? (parsed as { event_id: string }).event_id
        : undefined;
      const message = validateClientMessage(parsed);
      if (message.type !== 'response.create') {
        failTurn(400, {
          type: 'invalid_request_error',
          code: 'invalid_request_error',
          message: `Unsupported WebSocket event type '${message.type}'.`,
        });
        return;
      }

      const source = message.response && typeof message.response === 'object'
        ? message.response
        : Object.fromEntries(Object.entries(message).filter(([key]) => key !== 'type' && key !== 'event_id'));
      const payload = canonicalizeOpenAIResponsesPayload({ ...source, stream: true });
      if (!('input' in payload)) {
        failTurn(400, {
          type: 'invalid_request_error',
          code: payload.error.code ?? 'invalid_request_error',
          message: payload.error.message,
          param: payload.error.param,
        });
        return;
      }

      previousResponseId = payload.previous_response_id ?? undefined;
      const startedAt = Date.now();
      const createdAt = Math.floor(startedAt / 1000);
      const runtimeLocation = getRuntimeLocation(c.req.raw);

      dump = apiKey.dumpRetentionSeconds === null
        ? null
        : new DumpAccumulator(
            apiKey,
            {
              method: 'WS',
              path: c.req.path,
              headers: webHeaderPairs(c.req.raw.headers),
              bodyByteLength: requestBytes.byteLength,
              streamError: null,
            },
            requestBytes,
            startedAt,
            sessionScheduler,
            true,
            undefined,
            {
              repo: bindings.repo,
              dumpStore: bindings.dumpStore,
              dumpBroker: bindings.dumpBroker,
            },
          );
      dump?.requestedModel(payload.model);

      const auth: GatewayAuth = {
        user,
        apiKey,
        upstreamIds: apiKey.upstreamIds,
        randomizeUpstreams: apiKey.randomizeUpstreams,
      };
      const services = createGatewayServices({
        auth,
        startedAt,
        runtimeLocation,
        bindings,
        dump,
        ...deps.serviceOverrides?.(c),
      });

      const host = createHostScope({
        signal,
        waitUntil: sessionScheduler,
        ...(deps.log !== undefined ? { log: deps.log } : {}),
      });

      const call = host.run(
        deps.entry,
        {
          'http.headers': stripFlowayAuthHeaders(headersFromWebHeaders(c.req.raw.headers)),
          modelId: payload.model,
          payload,
          delivery: { createdAt },
          'ws.responseId': turn.responseId,
          'ws.sessionId': wsSessionId,
          'ws.warmup': payload.generate === false,
        },
        { services },
      );

      let answer: OpenAIResponsesWebSocketEntryOutput;
      try {
        answer = await call;
      } catch (error) {
        host.abort(call).discard();
        host.close();
        if (signal.aborted || isClosed()) return;
        // Pre-header internal panics preserve HTTP status 500 on WebSocket.
        failTurn(500, serverErrorEnvelope(error));
        dump?.failed(error);
        dump?.finalize(500, []);
        return;
      }

      if (answer.outcome.kind === 'error') {
        host.abort(call).discard();
        host.close();
        const status = protocolErrorStatus(answer.outcome.error, answer.http);
        const headers = protocolErrorHeaders(answer.outcome.error, answer.http);
        const rawRetryAfter = getHeader(headers, 'retry-after');
        const retryAfter = rawRetryAfter === undefined ? undefined : unwrapSecret(rawRetryAfter);
        const errorBody = normalizeErrorBody(parseMaybeJson(answer.outcome.error.body, headers), status);
        failTurn(status, errorBody, retryAfter);
        dump?.finalize(status, []);
        return;
      }

      if (answer.outcome.kind !== 'stream') {
        host.abort(call).discard();
        host.close();
        throw new Error('OpenAI Responses WebSocket expected a stream outcome');
      }

      const cursor = host.read(answer.outcome.stream);
      let pendingNext = pendingWsFrameResult(cursor.next());
      let terminalEvent: ClientOpenAIResponsesStreamEvent | undefined;
      let lastResponse: OpenAIResponsesResultEx | undefined;
      const pendingItems = new Map<number, string>();
      const completedItems = new Map<number, OpenAIResponsesOutputItemEx>();
      const sequence = createDownstreamSequence();

      let streamed = false;
      let sawSourceFailure = false;
      let completedNormally = false;
      let stoppedByDownstream = false;

      turn.requestInterrupt = (interruptEventId): void => {
        if (turn.interrupted || turn.terminal || !turn.created) return;
        turn.interrupted = true;
        sendJson(socket, {
          type: 'response.interrupt.accepted',
          response_id: turn.responseId,
          sequence_number: sequence.take(),
        }, interruptEventId, dump);
        const interruptRequestedAt = Date.now();
        turn.interruptWaitWarning = setTimeout(() => {
          console.warn('Floway: Responses WebSocket interrupt is still waiting for the upstream stream to stop after abort', {
            responseId: turn.responseId,
            model: payload.model,
            waitedMs: Date.now() - interruptRequestedAt,
          });
        }, INTERRUPT_UPSTREAM_ABORT_WARNING_MS);
        turn.abortController.abort(new Error('Responses generation interrupted by the client.'));
      };

      const clearInterruptWarning = (): void => {
        if (turn.interruptWaitWarning !== undefined) {
          clearTimeout(turn.interruptWaitWarning);
          turn.interruptWaitWarning = undefined;
        }
      };

      let streamFailed = false;
      try {
        while (true) {
          if ((signal.aborted && !turn.interrupted) || isClosed()) {
            stoppedByDownstream = true;
            return;
          }

          const next = await nextFrameOrKeepAlive(pendingNext, keepAliveIntervalMs);

          if (next.type === 'keep-alive') {
            if (!streamed) continue;
            if (!sendJson(socket, { type: KEEP_ALIVE_EVENT_TYPE, sequence_number: sequence.take() }, eventId, dump)) {
              stoppedByDownstream = true;
              return;
            }
            continue;
          }

          if (next.type === 'next-error') {
            if (turn.interrupted) break;
            throw next.error;
          }

          if (next.result.done) {
            completedNormally = true;
            break;
          }

          const step = next.result.value;
          if (!step.ok) {
            if (turn.interrupted) break;
            if (isAbortedUpstreamStreamError(step.error) || signal.aborted || isClosed()) {
              stoppedByDownstream = true;
              return;
            }
            throw upstreamStreamErrorToError(step.error);
          }

          pendingNext = pendingWsFrameResult(cursor.next());

          if (turn.interrupted) break;

          const event = step.value as ClientOpenAIResponsesStreamEvent;
          dump?.frame(eventFrame(event));

          if (event.type === 'error' || event.type === 'response.failed') {
            sawSourceFailure = true;
          }
          if ('response' in event && event.response && typeof event.response === 'object') {
            lastResponse = event.response;
          }
          if (event.type === 'response.created') {
            turn.created = true;
          }
          if (event.type === 'response.output_item.added' && typeof event.item.id === 'string') {
            pendingItems.set(event.output_index, event.item.id);
          }
          if (event.type === 'response.output_item.done') {
            pendingItems.delete(event.output_index);
            completedItems.set(event.output_index, event.item);
          }

          if (terminalEvent !== undefined) continue;

          if (isOpenAIResponsesTerminalEvent(event)) {
            turn.terminal = true;
            terminalEvent = event;
            continue;
          }

          if (!sendJson(socket, sequence.renumber(event), eventId, dump)) {
            stoppedByDownstream = true;
            return;
          }
          streamed = true;
        }

        clearInterruptWarning();

        if (turn.interrupted && !turn.terminal) {
          cursor.discard();
          // https://github.com/openai/codex/blob/12de0e395d3313bc564190d983cb4f5acf0be713/codex-rs/core/tests/suite/pending_input.rs#L1140-L1168
          for (const [outputIndex, itemId] of [...pendingItems].sort(([left], [right]) => left - right)) {
            const interruptedEvent: ClientOpenAIResponsesStreamEvent = {
              type: 'response.output_item.interrupted',
              response_id: turn.responseId,
              item_id: itemId,
              output_index: outputIndex,
              sequence_number: sequence.take(),
            };
            dump?.frame(eventFrame(interruptedEvent));
            if (!sendJson(socket, interruptedEvent, eventId, dump)) {
              stoppedByDownstream = true;
              return;
            }
          }

          await session.commitInterruptedTurn(turn.responseId);

          const output = [...completedItems]
            .sort(([left], [right]) => left - right)
            .map(([, item]) => item);
          const incompleteResponse = completeResponseResource(
            {
              ...lastResponse,
              id: turn.responseId,
              object: lastResponse?.object ?? 'response',
              model: lastResponse?.model ?? payload.model,
              status: 'incomplete',
              output,
              error: null,
              incomplete_details: { reason: 'interrupted' },
            },
            {
              request: payload,
              createdAt,
              stored: true,
            },
            true,
          );
          const incompleteEvent: ClientOpenAIResponsesStreamEvent = {
            type: 'response.incomplete',
            sequence_number: sequence.take(),
            response: incompleteResponse,
          };
          dump?.frame(eventFrame(incompleteEvent));
          turn.terminal = true;
          if (!sendJson(socket, incompleteEvent, eventId, dump)) {
            stoppedByDownstream = true;
            return;
          }
          completedNormally = true;
          return;
        }

        if (terminalEvent === undefined && !sawSourceFailure) {
          throw new Error(OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE);
        }

        if (terminalEvent !== undefined) {
          if (!sendJson(socket, sequence.renumber(terminalEvent), eventId, dump)) {
            stoppedByDownstream = true;
            return;
          }
        }
        turn.terminal = true;
      } catch (error) {
        if ((signal.aborted && !turn.interrupted) || isClosed()) {
          stoppedByDownstream = true;
          return;
        }
        streamFailed = true;
        failTurn(500, serverErrorEnvelope(error));
        dump?.failed(error);
      } finally {
        clearInterruptWarning();
        turn.requestInterrupt = undefined;
        session.clearTurnCommit(turn.responseId);
        cursor.discard();
        host.abort(call).discard();
        host.close();

        const turnEndedFailed = streamFailed || sawSourceFailure || stoppedByDownstream || !completedNormally;
        if (turnEndedFailed) {
          evictPreviousSnapshot();
          if (!streamFailed) {
            dump?.failed(`responses ws turn failed (stopped=${stoppedByDownstream}, source-failed=${sawSourceFailure})`);
          }
        }
        dump?.finalize(turnEndedFailed ? 500 : 200, []);
      }
    } catch (error) {
      if (signal.aborted || isClosed()) return;
      if (error instanceof WebSocketClientMessageError) {
        failTurn(400, {
          type: 'invalid_request_error',
          code: 'invalid_request_error',
          message: error.message,
        });
        return;
      }
      failTurn(500, serverErrorEnvelope(error));
      if (dump !== null) {
        dump.failed(error);
        dump.finalize(500, []);
      }
    }
  };

  const createWebSocketEvents = (c: AuthedContext): OpenAIResponsesWebSocketHandlers => {
    const authenticatedRawKey = apiKeyFromContext(c).key;
    const bindings = deps.resolveBindings?.(c) ?? resolveDefaultPipelineBindings();
    const session = createOpenAIResponsesWsSession();
    const wsSessionId = registerOpenAIResponsesWsSession(session);

    let closed = false;
    let activeAbortController: AbortController | undefined;
    let activeTurn: ActiveOpenAIResponsesWebSocketTurn | undefined;
    const terminalResponseIds = new Set<string>();
    let queue = Promise.resolve();

    // Session-scoped BackgroundScheduler registered once while the 101 fetch
    // handler is active so Cloudflare Workers waitUntil survives after upgrade.
    const pendingWork = new Set<Promise<unknown>>();
    let sessionClosedResolve: (() => void) | undefined;
    const sessionClosed = new Promise<void>(resolve => { sessionClosedResolve = resolve; });
    const sessionScheduler: BackgroundScheduler = promise => {
      const tracked: Promise<unknown> = Promise.resolve(promise)
        .catch(err => console.error('[ws-background]', err))
        .finally(() => { pendingWork.delete(tracked); });
      pendingWork.add(tracked);
    };
    const rootWaitUntil = deps.waitUntil?.(c) ?? backgroundSchedulerFromContext(c);
    rootWaitUntil((async () => {
      await sessionClosed;
      while (pendingWork.size > 0) {
        await Promise.allSettled([...pendingWork]);
      }
    })());

    const closeActiveRequest = (): void => {
      if (closed) return;
      closed = true;
      activeAbortController?.abort();
      unregisterOpenAIResponsesWsSession(wsSessionId);
      sessionClosedResolve?.();
    };

    return {
      onClose: closeActiveRequest,
      onError: closeActiveRequest,
      onMessage: (event, socket) => {
        const control = parseControlMessage(event.data);
        if (control?.type === 'response.interrupt') {
          const handled = handleInterruptMessage(
            control,
            socket,
            activeTurn,
            terminalResponseIds,
            c,
            bindings.repo,
            authenticatedRawKey,
          );
          sessionScheduler(handled);
          return;
        }
        queue = queue
          .then(async () => {
            if (closed) return;
            const abortController = new AbortController();
            const turn: ActiveOpenAIResponsesWebSocketTurn = {
              responseId: createOpenAIResponsesResponseId(),
              abortController,
              created: false,
              interrupted: false,
              terminal: false,
            };
            activeAbortController = abortController;
            activeTurn = turn;
            try {
              await handleClientMessage({
                c,
                bindings,
                socket,
                session,
                wsSessionId,
                data: event.data,
                authenticatedRawKey,
                turn,
                isClosed: () => closed,
                sessionScheduler,
              });
            } finally {
              if (activeAbortController === abortController) activeAbortController = undefined;
              if (activeTurn === turn) activeTurn = undefined;
              if (turn.terminal) terminalResponseIds.add(turn.responseId);
            }
          })
          .catch(error => {
            if (!closed) sendError(socket, 500, serverErrorEnvelope(error));
          });
        sessionScheduler(queue);
      },
    };
  };

  return async (c: AuthedContext): Promise<Response> => {
    if (c.req.header('upgrade')?.toLowerCase() !== 'websocket') {
      return Response.json({ error: 'Expected Upgrade: websocket' }, { status: 426 });
    }

    const events = createWebSocketEvents(c);
    c.header(OPENAI_RESPONSES_REASONING_INCLUDED_HEADER, OPENAI_RESPONSES_REASONING_INCLUDED_VALUE);
    if (_openaiResponsesWebSocketUpgradeResolver !== null) {
      return await _openaiResponsesWebSocketUpgradeResolver(c, events);
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    server.accept();

    server.addEventListener('close', event => events.onClose(event, server));
    server.addEventListener('error', event => events.onError(event, server));
    server.addEventListener('message', event => events.onMessage(event, server));

    return new Response(null, { status: 101, webSocket: client } as ResponseInit & { readonly webSocket: WebSocket });
  };
};
