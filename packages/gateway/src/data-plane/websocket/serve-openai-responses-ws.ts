import type { Context } from 'hono';

import { openDumpAccumulator, type DumpAccumulator } from '../../dump/accumulator.ts';
import {
  apiKeyFromContext,
  authenticateApiKey,
  type AuthedContext,
  userFromContext,
} from '../../middleware/auth.ts';
import { getRepo } from '../../repo/index.ts';
import type { Repo } from '../../repo/types.ts';
import { backgroundSchedulerFromContext } from '../../runtime/background.ts';
import { getRuntimeLocation } from '../../runtime/runtime-info.ts';
import type {
  OpenAIResponsesWebSocketDelivery,
  OpenAIResponsesWsSession,
} from '../pipelines/chat/common/facts.ts';
import type { GatewayAuth, SelectedCandidate, UsageEntry } from '../pipelines/common/facts.ts';
import { encodeUtf8 } from '../pipelines/common/lib/body-reader.ts';
import { httpHeadersToPairs } from '../pipelines/common/lib/headers.ts';
import { DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS } from '../pipelines/common/lib/sse.ts';
import { dumpTokenUsageFromEntry } from '../pipelines/common/lib/usage.ts';
import {
  createGatewayServices,
  type GatewayServices,
  type LocalWebSearchService,
} from '../pipelines/common/services.ts';
import {
  getHeader,
  headersFromWeb,
  type HttpHeaders,
  type HttpResponseFact,
  type HttpStreamError,
} from '@floway-dev/http';
import {
  createHostScope,
  type Deferred,
  type Entry,
  type Result,
  type StreamCursor,
} from '@floway-dev/pipeline';
import type { BackgroundScheduler, ImageProcessor } from '@floway-dev/platform';
import {
  encodeHex,
  eventFrame,
  isJsonObject,
  type ProtocolStreamError,
} from '@floway-dev/protocols/common';
import {
  canonicalizeOpenAIResponsesPayload,
  isOpenAIResponsesTerminalEvent,
  OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesOutputItemEx,
  type OpenAIResponsesRequestPayloadEx,
  type OpenAIResponsesResultEx,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import {
  internalDebugErrorFields,
  toInternalDebugError,
  type ProtocolError,
  type UpstreamKind,
  type UpstreamOutcome,
  type UpstreamPlugin,
} from '@floway-dev/upstream';

// Codex reads this header on upgrade as the signal that server-reported usage
// accounts for historical encrypted reasoning.
// https://github.com/openai/codex/blob/a9b0815167c27ab13719dd12d13b63e02b70d221/codex-rs/codex-api/src/endpoint/responses_websocket.rs#L489-L539
export const OPENAI_RESPONSES_REASONING_INCLUDED_HEADER = 'x-reasoning-included';
export const OPENAI_RESPONSES_REASONING_INCLUDED_VALUE = 'true';

// Implementor-prefixed keep-alive frame type per the OpenResponses spec.
// https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/src/specifications/2026-04-24.mdx#L758-L765
export const KEEP_ALIVE_EVENT_TYPE = 'floway:keep_alive';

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

interface WorkerWebSocket extends WebSocket {
  accept(): void;
}

declare const WebSocketPair: {
  new (): {
    0: WorkerWebSocket;
    1: WorkerWebSocket;
  };
};

let upgradeResolver: OpenAIResponsesWebSocketUpgradeResolver | null = null;

export const initOpenAIResponsesWebSocketUpgradeResolver = (
  resolver: OpenAIResponsesWebSocketUpgradeResolver | null,
): void => {
  upgradeResolver = resolver;
};

export interface OpenAIResponsesWebSocketEntryInput {
  readonly 'http.headers': HttpHeaders;
  readonly 'serve.startedAt': number;
  readonly auth: GatewayAuth;
  readonly requestedModel: string;
  readonly payload: CanonicalOpenAIResponsesPayload;
  readonly delivery: OpenAIResponsesWebSocketDelivery;
  readonly 'ws.responseId': string;
  readonly 'ws.session': OpenAIResponsesWsSession;
}

export interface OpenAIResponsesWebSocketEntryOutput {
  readonly http: HttpResponseFact | null;
  readonly outcome: UpstreamOutcome<'openaiResponses'>;
  readonly selectedCandidate?: SelectedCandidate;
  readonly usage?: Deferred<readonly UsageEntry[]>;
}

export type OpenAIResponsesWebSocketEntry = Entry<
  OpenAIResponsesWebSocketEntryInput,
  OpenAIResponsesWebSocketEntryOutput,
  GatewayServices
>;

export interface CreateOpenAIResponsesWebSocketHandlerOptions {
  readonly entry: OpenAIResponsesWebSocketEntry;
  readonly plugins: Readonly<Partial<Record<UpstreamKind, UpstreamPlugin>>>;
  readonly createSession: () => OpenAIResponsesWsSession;
  readonly repo?: Repo;
  readonly imageProcessor?: ImageProcessor;
  readonly localWebSearch?: LocalWebSearchService;
  readonly waitUntil?: (work: Promise<unknown>) => void;
  readonly runtimeLocation?: string;
  readonly keepAliveIntervalMs?: number;
  readonly reauthenticate?: (c: AuthedContext, rawKey: string) => Promise<boolean>;
  readonly createResponseId?: () => string;
  readonly onBackgroundError?: (error: unknown) => void;
}

type OpenAIResponsesWebSocketClientEvent = Partial<OpenAIResponsesRequestPayloadEx> & {
  type: string;
  event_id?: string;
  response_id?: string;
  mode?: string;
  response?: Partial<OpenAIResponsesRequestPayloadEx>;
  [key: string]: unknown;
};

// Explicit turn/host state for graceful `response.interrupt`, keeping
// `host.abort(call)` pure cancellation without smuggling commands in
// `AbortSignal.reason` or walking `.cause` chains.
interface ActiveWsTurn {
  readonly responseId: string;
  created: boolean;
  interrupted: boolean;
  terminal: boolean;
  requestInterrupt?: ((eventId: string | undefined) => void) | undefined;
}

interface DownstreamSequence {
  renumber<T extends { readonly sequence_number?: number | undefined }>(event: T): T;
  take(): number;
}

const createDownstreamSequence = (): DownstreamSequence => {
  let shift = 0;
  let next = 0;
  return {
    renumber: <T extends { readonly sequence_number?: number | undefined }>(event: T): T => {
      if (typeof event.sequence_number !== 'number') return event;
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

const defaultCreateResponseId = (): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return `resp_${encodeHex(bytes)}`;
};

class WebSocketClientMessageError extends Error {}

const utf8Decoder = new TextDecoder();

const wsDataToBytes = (data: unknown): Uint8Array => {
  if (typeof data === 'string') return encodeUtf8(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  throw new WebSocketClientMessageError(`Unsupported WebSocket message data: ${typeof data}`);
};

const parseControlMessage = (data: unknown): OpenAIResponsesWebSocketClientEvent | undefined => {
  try {
    const parsed = JSON.parse(utf8Decoder.decode(wsDataToBytes(data))) as unknown;
    if (!parsed || typeof parsed !== 'object' || (parsed as { type?: unknown }).type !== 'response.interrupt') {
      return undefined;
    }
    return parsed as OpenAIResponsesWebSocketClientEvent;
  } catch {
    return undefined;
  }
};

const validateClientMessage = (parsed: unknown): OpenAIResponsesWebSocketClientEvent => {
  if (!parsed || typeof parsed !== 'object' || typeof (parsed as { type?: unknown }).type !== 'string') {
    throw new WebSocketClientMessageError('WebSocket message must be a JSON object with a string type.');
  }
  return parsed as OpenAIResponsesWebSocketClientEvent;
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

const normalizeProtocolErrorBody = (body: ProtocolError['body'], status: number): Record<string, unknown> => {
  const source = typeof body !== 'string'
    ? (isJsonObject(body.error) ? body.error : body)
    : { message: body };
  const type = typeof source.type === 'string'
    ? source.type
    : status >= 500 ? 'server_error' : 'invalid_request_error';
  const message = typeof source.message === 'string' && source.message.length > 0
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
  recordFrame = false,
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
  if (recordFrame) {
    dump?.clientFrame(eventFrame(value));
  }
  dump?.recordSentPayloadBytes(encodeUtf8(text).byteLength);
  return true;
};

// https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/src/specifications/2026-04-24.mdx#L166
const sendError = (
  socket: OpenAIResponsesWebSocketSocket,
  status: number,
  error: Record<string, unknown>,
  eventId?: string,
  dump?: DumpAccumulator | null,
  retryAfter?: string,
): void => {
  const headers = retryAfter === undefined ? undefined : { 'retry-after': retryAfter };
  sendJson(socket, { type: 'error', status, error, ...(headers === undefined ? {} : { headers }) }, eventId, dump, false);
};

export const createOpenAIResponsesWebSocketEvents = (
  c: AuthedContext,
  options: CreateOpenAIResponsesWebSocketHandlerOptions,
): OpenAIResponsesWebSocketHandlers => {
  const authenticatedRawKey = apiKeyFromContext(c).key;
  const repo = options.repo ?? getRepo();
  const runtimeLocation = options.runtimeLocation ?? getRuntimeLocation(c.req.raw);
  const reauthenticate = options.reauthenticate ?? authenticateApiKey;
  const createResponseId = options.createResponseId ?? defaultCreateResponseId;
  const keepAliveIntervalMs = options.keepAliveIntervalMs ?? DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS;
  const onBackgroundError = options.onBackgroundError
    ?? (error => console.error('[ws-background]', error));

  const session = options.createSession();
  const connectionAbort = new AbortController();
  let closed = false;
  let activeTurn: ActiveWsTurn | undefined;
  const terminalResponseIds = new Set<string>();
  let queue = Promise.resolve();

  // Register one lifetime waitUntil promise up front while the fetch handler
  // is still active (required on Cloudflare Workers after returning 101) and
  // drain every per-turn background task until the socket closes and empties.
  const pendingWork = new Set<Promise<unknown>>();
  let sessionClosedResolve: (() => void) | undefined;
  const sessionClosed = new Promise<void>(resolve => { sessionClosedResolve = resolve; });
  const sessionScheduler: BackgroundScheduler = promise => {
    const tracked: Promise<unknown> = Promise.resolve(promise)
      .catch(onBackgroundError)
      .finally(() => { pendingWork.delete(tracked); });
    pendingWork.add(tracked);
  };
  const outerWaitUntil = options.waitUntil ?? backgroundSchedulerFromContext(c);
  outerWaitUntil((async () => {
    await sessionClosed;
    while (pendingWork.size > 0) {
      await Promise.allSettled([...pendingWork]);
    }
  })());

  const closeActiveConnection = (): void => {
    if (closed) return;
    closed = true;
    connectionAbort.abort();
    sessionClosedResolve?.();
  };

  const handleInterruptMessage = async (
    message: OpenAIResponsesWebSocketClientEvent,
    socket: OpenAIResponsesWebSocketSocket,
  ): Promise<void> => {
    const eventId = typeof message.event_id === 'string' ? message.event_id : undefined;
    if (!(await reauthenticate(c, authenticatedRawKey))) {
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

  const handleClientMessage = async (
    socket: OpenAIResponsesWebSocketSocket,
    data: unknown,
    turn: ActiveWsTurn,
  ): Promise<void> => {
    let bytes: Uint8Array;
    try {
      bytes = wsDataToBytes(data);
    } catch (error) {
      if (error instanceof WebSocketClientMessageError) {
        sendError(socket, 400, { type: 'invalid_request_error', code: 'invalid_request_error', message: error.message });
        return;
      }
      throw error;
    }

    if (!(await reauthenticate(c, authenticatedRawKey))) {
      sendError(socket, 401, { type: 'authentication_error', code: 'invalid_api_key', message: 'Invalid API key.' });
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(utf8Decoder.decode(bytes)) as unknown;
    } catch (cause) {
      sendError(socket, 400, {
        type: 'invalid_request_error',
        code: 'invalid_request_error',
        message: `WebSocket message must be valid JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
      });
      return;
    }

    const eventId = parsed && typeof parsed === 'object' && typeof (parsed as { event_id?: unknown }).event_id === 'string'
      ? (parsed as { event_id: string }).event_id
      : undefined;

    let message: OpenAIResponsesWebSocketClientEvent;
    try {
      message = validateClientMessage(parsed);
    } catch (error) {
      if (error instanceof WebSocketClientMessageError) {
        sendError(socket, 400, { type: 'invalid_request_error', code: 'invalid_request_error', message: error.message }, eventId);
        return;
      }
      throw error;
    }

    if (message.type !== 'response.create') {
      sendError(socket, 400, {
        type: 'invalid_request_error',
        code: 'invalid_request_error',
        message: `Unsupported WebSocket event type '${message.type}'.`,
      }, eventId);
      return;
    }

    const source = message.response && typeof message.response === 'object'
      ? message.response
      : Object.fromEntries(Object.entries(message).filter(([key]) => key !== 'type' && key !== 'event_id'));

    const payload = canonicalizeOpenAIResponsesPayload({ ...source, stream: true });
    if (!('input' in payload)) {
      sendError(socket, 400, {
        type: 'invalid_request_error',
        code: payload.error.code ?? 'invalid_request_error',
        message: payload.error.message,
        param: payload.error.param,
      }, eventId);
      return;
    }

    const apiKey = apiKeyFromContext(c);
    const user = userFromContext(c);
    const activeApiKeyId = apiKey.id;
    const previousResponseId = payload.previous_response_id ?? undefined;
    const startedAt = Date.now();
    const upgradeUrl = new URL(c.req.url);
    const inboundHeaders = headersFromWeb(c.req.raw.headers);

    const dump = openDumpAccumulator({
      apiKey,
      method: 'WS',
      path: `${upgradeUrl.pathname}${upgradeUrl.search}`,
      headers: httpHeadersToPairs(inboundHeaders),
      requestBody: bytes,
      startedAt,
      repo,
    });
    dump?.setWantsStream(true);
    dump?.requestedModel(payload.model);

    const evictPreviousResponse = (): void => {
      if (previousResponseId === undefined) return;
      session.evictSnapshot(activeApiKeyId, previousResponseId);
    };

    const failTurn = (status: number, error: Record<string, unknown>, retryAfter?: string): void => {
      evictPreviousResponse();
      sendError(socket, status, error, eventId, dump, retryAfter);
    };

    const services = createGatewayServices({
      repo,
      runtimeLocation,
      plugins: options.plugins,
      serverSecret: apiKey.serverSecret,
      dump,
      ...(options.imageProcessor !== undefined ? { imageProcessor: options.imageProcessor } : {}),
      ...(options.localWebSearch !== undefined ? { localWebSearch: options.localWebSearch } : {}),
    });

    const host = createHostScope({
      signal: connectionAbort.signal,
      waitUntil: sessionScheduler,
    });

    const call = host.run(
      options.entry,
      {
        'http.headers': inboundHeaders,
        'serve.startedAt': startedAt,
        auth: { apiKey, user },
        requestedModel: payload.model,
        payload,
        delivery: { createdAt: Math.floor(startedAt / 1000) },
        'ws.responseId': turn.responseId,
        'ws.session': session,
      },
      { services },
    );

    let answer: OpenAIResponsesWebSocketEntryOutput;
    try {
      answer = await call;
    } catch (panic) {
      host.abort(call, panic).discard();
      host.close();
      if (!closed && !connectionAbort.signal.aborted) {
        failTurn(500, serverErrorEnvelope(panic));
      }
      if (dump !== null) {
        dump.failed(panic);
        sessionScheduler(dump.write({ status: 500, headers: [], rawCaptured: false }));
      }
      return;
    }

    if (dump !== null) {
      if (answer.selectedCandidate !== undefined) {
        dump.setSelectedCandidate({
          upstreamId: answer.selectedCandidate.upstream.id,
          model: answer.selectedCandidate.model.id,
          targetApi: answer.selectedCandidate.targetApi ?? null,
        });
      }
      if (answer.usage !== undefined) {
        const usageRead = host.read(answer.usage);
        sessionScheduler(usageRead.then(() => undefined));
        dump.setMetadataPromise(
          usageRead.then(
            entries => {
              const last = entries.at(-1);
              if (last !== undefined) {
                dump.setUsage(last.modelIdentity, dumpTokenUsageFromEntry(last));
              }
            },
            () => undefined,
          ),
        );
      }
    }

    if (answer.outcome.kind === 'error') {
      const protocolError = answer.outcome.error;
      const status = protocolError.status ?? answer.http?.status ?? 502;
      const errorHeaders = protocolError.headers ?? answer.http?.headers;
      const retryAfter = errorHeaders !== undefined ? getHeader(errorHeaders, 'retry-after') : undefined;
      dump?.error(protocolError.source === 'upstream' ? 'upstream' : 'gateway', answer.selectedCandidate?.upstream.id);
      if (!closed && !connectionAbort.signal.aborted) {
        failTurn(status, normalizeProtocolErrorBody(protocolError.body, status), retryAfter);
      }
      host.discard(call);
      host.close();
      if (dump !== null) {
        sessionScheduler(dump.write({ status, headers: [], rawCaptured: false }));
      }
      return;
    }

    if (answer.outcome.kind === 'result') {
      const unexpectedError = new Error('OpenAI Responses WebSocket pipeline returned a scalar result instead of a stream');
      host.abort(call, unexpectedError).discard();
      host.close();
      if (!closed && !connectionAbort.signal.aborted) {
        failTurn(500, serverErrorEnvelope(unexpectedError));
      }
      if (dump !== null) {
        dump.failed(unexpectedError);
        sessionScheduler(dump.write({ status: 500, headers: [], rawCaptured: false }));
      }
      return;
    }

    const cursor: StreamCursor<OpenAIResponsesStreamEventEx, ProtocolStreamError<HttpStreamError>> =
      host.read(answer.outcome.stream);
    const sequence = createDownstreamSequence();
    const completedItems = new Map<number, OpenAIResponsesOutputItemEx>();
    const pendingItems = new Map<number, string>();
    let lastResponse: OpenAIResponsesResultEx | undefined;
    let terminalEvent: OpenAIResponsesStreamEventEx | undefined;
    let streamed = false;
    let turnStatus = 200;
    let turnFailed = false;
    let dumpErrorRecorded = false;
    let cursorNeedsDiscard = true;

    type PullOutcome =
      | { readonly kind: 'item'; readonly result: IteratorResult<Result<OpenAIResponsesStreamEventEx, ProtocolStreamError<HttpStreamError>>, void> }
      | { readonly kind: 'throw'; readonly error: unknown };

    let pendingPull: Promise<IteratorResult<Result<OpenAIResponsesStreamEventEx, ProtocolStreamError<HttpStreamError>>, void>> | undefined;
    let pendingOutcome: PullOutcome | undefined;
    let pullPanicHandled = false;
    let wake: (() => void) | undefined;

    const startPull = (): void => {
      pendingOutcome = undefined;
      const pull = cursor.next();
      pendingPull = pull;
      void pull.then(
        result => {
          pendingOutcome = { kind: 'item', result };
          wake?.();
        },
        error => {
          pendingOutcome = { kind: 'throw', error };
          wake?.();
        },
      );
    };

    const emitInterruptedCompletion = async (): Promise<void> => {
      if (turn.terminal) return;
      for (const [outputIndex, itemId] of [...pendingItems].sort(([left], [right]) => left - right)) {
        const interruptedItem = {
          type: 'response.output_item.interrupted' as const,
          response_id: turn.responseId,
          item_id: itemId,
          output_index: outputIndex,
          sequence_number: sequence.take(),
        };
        sendJson(socket, interruptedItem, eventId, dump, true);
      }

      const output = [...completedItems]
        .sort(([left], [right]) => left - right)
        .map(([, item]) => item);
      const outputItemIds = output.flatMap(item => (
        typeof item.id === 'string' && item.id.length > 0 ? [item.id] : []
      ));
      await session.commitInterruptedSnapshot(turn.responseId, outputItemIds);

      const completedAt = Math.floor(Date.now() / 1000);
      // `response.interrupt` is accepted only after `response.created`, so
      // `lastResponse` is guaranteed to hold the client response envelope.
      const incompleteResponse = lastResponse !== undefined
        ? {
            ...lastResponse,
            status: 'incomplete' as const,
            completed_at: completedAt,
            output,
            error: null,
            incomplete_details: { reason: 'interrupted' },
          }
        : {
            id: turn.responseId,
            object: 'response' as const,
            model: payload.model,
            status: 'incomplete' as const,
            completed_at: completedAt,
            output,
            error: null,
            incomplete_details: { reason: 'interrupted' },
          };
      const incompleteEvent = {
        type: 'response.incomplete' as const,
        sequence_number: sequence.take(),
        response: incompleteResponse,
      };
      sendJson(socket, incompleteEvent, eventId, dump, true);
      turn.terminal = true;
    };

    turn.requestInterrupt = interruptEventId => {
      if (turn.interrupted || turn.terminal || !turn.created) return;
      turn.interrupted = true;
      sendJson(socket, {
        type: 'response.interrupt.accepted',
        response_id: turn.responseId,
        sequence_number: sequence.take(),
      }, interruptEventId, dump, true);
      // Pure cancellation on the active pipeline call — interrupt state lives on `turn`.
      host.abort(call);
      wake?.();
    };

    try {
      for (;;) {
        if (turn.interrupted) {
          await emitInterruptedCompletion();
          break;
        }
        if (closed || connectionAbort.signal.aborted) {
          turnFailed = true;
          break;
        }

        startPull();
        while (pendingOutcome === undefined) {
          if (turn.interrupted || closed || connectionAbort.signal.aborted) break;
          const outcome = await new Promise<'ready' | 'tick' | 'wake'>(resolve => {
            let settled = false;
            const finish = (kind: 'ready' | 'tick' | 'wake') => {
              if (settled) return;
              settled = true;
              wake = undefined;
              clearTimeout(timer);
              connectionAbort.signal.removeEventListener('abort', onWake);
              resolve(kind);
            };
            const onWake = () => finish('wake');
            const timer = setTimeout(() => finish('tick'), keepAliveIntervalMs);
            wake = () => finish(pendingOutcome !== undefined ? 'ready' : 'wake');
            connectionAbort.signal.addEventListener('abort', onWake, { once: true });
            if (pendingOutcome !== undefined) finish('ready');
            else if (turn.interrupted || closed || connectionAbort.signal.aborted) finish('wake');
          });

          if (outcome === 'tick' && pendingOutcome === undefined && !turn.interrupted && !closed) {
            if (!streamed) continue;
            if (!sendJson(socket, { type: KEEP_ALIVE_EVENT_TYPE, sequence_number: sequence.take() }, eventId, dump, false)) {
              turnFailed = true;
              break;
            }
          }
        }

        if (turn.interrupted) {
          await emitInterruptedCompletion();
          break;
        }
        if (turnFailed || closed || connectionAbort.signal.aborted) {
          turnFailed = true;
          break;
        }
        if (pendingOutcome === undefined) continue;

        const settled = pendingOutcome;
        pendingPull = undefined;
        pendingOutcome = undefined;

        if (settled.kind === 'throw') {
          cursorNeedsDiscard = false;
          pullPanicHandled = true;
          throw settled.error;
        }

        const step = settled.result;
        if (step.done) {
          cursorNeedsDiscard = false;
          break;
        }

        if (!step.value.ok) {
          cursorNeedsDiscard = false;
          const err = step.value.error;
          turnFailed = true;
          turnStatus = 500;
          if (turn.created) turn.terminal = true;
          const messageText = err.kind === 'transport'
            ? err.message
            : (err.cause instanceof Error ? err.cause.message : String(err.cause));
          dump?.failed(messageText);
          dumpErrorRecorded = true;
          if (!closed && !connectionAbort.signal.aborted) {
            const failureEvent = err.kind === 'protocol' && err.event !== undefined ? err.event : undefined;
            const notification = failureEvent !== undefined && isJsonObject(failureEvent.notification)
              ? failureEvent.notification
              : undefined;
            const failed = failureEvent !== undefined && isJsonObject(failureEvent.failed)
              ? failureEvent.failed
              : undefined;
            if (notification !== undefined || failed !== undefined) {
              if (notification !== undefined) {
                sendJson(socket, sequence.renumber(notification), eventId, dump, true);
              }
              if (failed !== undefined) {
                const rewrittenFailed = isJsonObject(failed.response)
                  ? { ...failed, response: { ...failed.response, id: turn.responseId } }
                  : failed;
                sendJson(socket, sequence.renumber(rewrittenFailed), eventId, dump, true);
                turn.terminal = true;
              }
            } else {
              failTurn(500, {
                type: 'server_error',
                code: 'server_error',
                message: messageText,
              });
            }
          }
          break;
        }

        const event = step.value.value;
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
          if (event.type === 'response.incomplete' && event.response.error != null) {
            turnFailed = true;
          }
          continue;
        }

        const renumbered = sequence.renumber(event);
        if (!sendJson(socket, renumbered, eventId, dump, true)) {
          turnFailed = true;
          break;
        }
        streamed = true;
      }

      if (!turn.interrupted && !turnFailed && !closed && !connectionAbort.signal.aborted) {
        if (terminalEvent === undefined) {
          turnFailed = true;
          turnStatus = 500;
          const missingError = new Error(OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE);
          dump?.failed(missingError);
          dumpErrorRecorded = true;
          failTurn(500, serverErrorEnvelope(missingError));
        } else {
          const renumberedTerminal = sequence.renumber(terminalEvent);
          if (!sendJson(socket, renumberedTerminal, eventId, dump, true)) {
            turnFailed = true;
          }
          turn.terminal = true;
        }
      } else if (terminalEvent !== undefined && turnFailed && !turn.interrupted && !closed && !connectionAbort.signal.aborted) {
        const renumberedTerminal = sequence.renumber(terminalEvent);
        sendJson(socket, renumberedTerminal, eventId, dump, true);
        turn.terminal = true;
      }
    } catch (panic) {
      turnFailed = true;
      turnStatus = 500;
      dump?.failed(panic);
      dumpErrorRecorded = true;
      if (closed || connectionAbort.signal.aborted) {
        sessionScheduler(Promise.reject(panic));
      } else {
        failTurn(500, serverErrorEnvelope(panic));
      }
    } finally {
      turn.requestInterrupt = undefined;
      if (!pullPanicHandled) {
        if (pendingOutcome?.kind === 'throw') {
          cursorNeedsDiscard = false;
          sessionScheduler(Promise.reject(pendingOutcome.error));
        } else if (pendingPull !== undefined && pendingOutcome === undefined) {
          sessionScheduler(pendingPull.then(() => undefined));
        }
      }
      if (turnFailed) {
        if (turnStatus === 200) turnStatus = 500;
        if (!dumpErrorRecorded) dump?.failed('responses ws turn failed');
        evictPreviousResponse();
      }
      if (cursorNeedsDiscard) {
        cursor.discard();
      }
      host.abort(call).discard();
      host.close();
      if (dump !== null) {
        sessionScheduler(dump.write({
          status: turnFailed ? turnStatus : 200,
          headers: [],
          rawCaptured: false,
        }));
      }
    }
  };

  return {
    onClose: closeActiveConnection,
    onError: closeActiveConnection,
    onMessage: (event, socket) => {
      const control = parseControlMessage(event.data);
      if (control?.type === 'response.interrupt') {
        sessionScheduler(handleInterruptMessage(control, socket));
        return;
      }

      queue = queue
        .then(async () => {
          if (closed) return;
          const turn: ActiveWsTurn = {
            responseId: createResponseId(),
            created: false,
            interrupted: false,
            terminal: false,
          };
          activeTurn = turn;
          try {
            await handleClientMessage(socket, event.data, turn);
          } finally {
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

export const createOpenAIResponsesWebSocketHandler = (
  options: CreateOpenAIResponsesWebSocketHandlerOptions,
) => async (c: AuthedContext): Promise<Response> => {
  if (c.req.header('upgrade')?.toLowerCase() !== 'websocket') {
    return Response.json({ error: 'Expected Upgrade: websocket' }, { status: 426 });
  }

  const events = createOpenAIResponsesWebSocketEvents(c, options);
  c.header(OPENAI_RESPONSES_REASONING_INCLUDED_HEADER, OPENAI_RESPONSES_REASONING_INCLUDED_VALUE);
  if (upgradeResolver !== null) {
    return await upgradeResolver(c, events);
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
