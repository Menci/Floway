import type { Context } from 'hono';

import { openDumpAccumulator, type DumpAccumulator } from '../../dump/accumulator.ts';
import { recordSelectedDumpMetadata } from '../../dump/selected-usage.ts';
import { apiKeyFromContext, authenticateApiKey, userFromContext, type AuthedContext } from '../../middleware/auth.ts';
import { getRepo } from '../../repo/index.ts';
import { backgroundSchedulerFromContext } from '../../runtime/background.ts';
import { getRuntimeLocation } from '../../runtime/runtime-info.ts';
import { OpenAIResponsesInterruption } from '../pipelines/chat/openai-responses/lib/interruption.ts';
import {
  OPENAI_RESPONSES_REASONING_INCLUDED_HEADER,
  OPENAI_RESPONSES_REASONING_INCLUDED_VALUE,
} from '../pipelines/chat/openai-responses/lib/response-headers.ts';
import { createOpenAIResponsesResponseId } from '../pipelines/chat/openai-responses/lib/response-id.ts';
import { openAIResponsesFailureEvents } from '../pipelines/chat/openai-responses/lib/stream-error.ts';
import type { OpenAIResponsesWebSocketEntry } from '../pipelines/chat/openai-responses/websocket.ts';
import type { SelectedCandidate, UsageObservation } from '../pipelines/common/facts.ts';
import { getGatewayEntries } from '../pipelines/common/lib/plugins.ts';
import { createOpenAIResponsesWsSession } from '../pipelines/common/lib/responses-store.ts';
import { DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS } from '../pipelines/common/lib/streaming.ts';
import { createGatewayServices } from '../pipelines/common/services.ts';
import { getHeader } from '@floway-dev/http';
import { createHostScope, type Result, type StreamCursor } from '@floway-dev/pipeline';
import type { BackgroundScheduler } from '@floway-dev/platform';
import { eventFrame, isJsonObject, type JsonObject } from '@floway-dev/protocols/common';
import {
  isOpenAIResponsesTerminalEvent,
  OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE,
  openaiResponsesResultToEvents,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import { internalDebugErrorFields, toInternalDebugError, type ProtocolStreamError } from '@floway-dev/upstream';

interface WorkerWebSocket extends WebSocket {
  accept(): void;
}

interface OpenAIResponsesWebSocketSocket {
  readonly readyState: number;
  send(data: string): void;
}

const UTF8_ENCODER = new TextEncoder();

// Our implementor slug prefixes the keep-alive's wire type; the spec reserves
// every unprefixed type for itself, gives `acme:trace_event` as the form, and
// makes `type` and `sequence_number` the only mandatory fields — which is all
// this frame carries.
// https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/src/specifications/2026-04-24.mdx#L758-L765
// A slug type is inert in openai-node's WebSocket reader: the frame is emitted
// under its own literal type name, nothing is listening on that name, and only
// a frame typed `error` is routed into the socket's error path.
// https://github.com/openai/openai-node/blob/d77cf24d9f3885739c6cba76bc009abf0ab97428/src/resources/responses/ws-base.ts#L346-L371
export const KEEP_ALIVE_EVENT_TYPE = 'floway:keep_alive';
export const INTERRUPT_UPSTREAM_ABORT_WARNING_MS = 5_000;
export const MAX_TERMINAL_RESPONSE_IDS = 1_024;

export interface OpenAIResponsesWebSocketHandlers {
  onMessage(event: { readonly data: unknown }, socket: OpenAIResponsesWebSocketSocket): void;
  onClose(event: unknown, socket: OpenAIResponsesWebSocketSocket): void;
  onError(event: unknown, socket: OpenAIResponsesWebSocketSocket): void;
}

type OpenAIResponsesWebSocketUpgradeResolver = (
  c: Context,
  events: OpenAIResponsesWebSocketHandlers,
) => Response | Promise<Response>;

let upgradeResolver: OpenAIResponsesWebSocketUpgradeResolver | null = null;

export const initOpenAIResponsesWebSocketUpgradeResolver = (
  resolver: OpenAIResponsesWebSocketUpgradeResolver,
): void => {
  upgradeResolver = resolver;
};

declare const WebSocketPair: {
  new(): {
    0: WorkerWebSocket;
    1: WorkerWebSocket;
  };
};

interface InterruptMessage {
  readonly event_id?: unknown;
  readonly response_id?: unknown;
  readonly mode?: unknown;
}

interface ActiveOpenAIResponsesWebSocketTurn {
  readonly responseId: string;
  readonly abortController: AbortController;
  created: boolean;
  interrupted: boolean;
  terminal: boolean;
  interruptWaitWarning?: ReturnType<typeof setTimeout> | undefined;
  requestInterrupt?: ((eventId: string | undefined) => void) | undefined;
}

export interface CreateOpenAIResponsesWebSocketHandlerOptions {
  readonly entry?: OpenAIResponsesWebSocketEntry;
  readonly keepAliveIntervalMs?: number;
  readonly maxTerminalResponseIds?: number;
}

const rememberTerminalResponseId = (
  ids: Set<string>,
  responseId: string,
  maxSize: number,
): void => {
  if (ids.has(responseId)) return;
  while (ids.size >= maxSize) {
    const oldest = ids.values().next();
    if (oldest.done) break;
    ids.delete(oldest.value);
  }
  ids.add(responseId);
};

const isErrorTerminalEvent = (event: OpenAIResponsesStreamEventEx): boolean =>
  event.type === 'response.failed'
  || (event.type === 'response.incomplete' && event.response.error !== null);

export const createOpenAIResponsesWebSocketHandler = (
  options: CreateOpenAIResponsesWebSocketHandlerOptions = {},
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

  return new Response(null, {
    status: 101,
    headers: {
      [OPENAI_RESPONSES_REASONING_INCLUDED_HEADER]: OPENAI_RESPONSES_REASONING_INCLUDED_VALUE,
    },
    webSocket: client,
  } as ResponseInit & { readonly webSocket: WebSocket });
};

export const openaiResponsesWebSocket = createOpenAIResponsesWebSocketHandler();

const createOpenAIResponsesWebSocketEvents = (
  c: AuthedContext,
  options: CreateOpenAIResponsesWebSocketHandlerOptions,
): OpenAIResponsesWebSocketHandlers => {
  // The upgrade authenticates the connection, but every response.create is a
  // separate data-plane request. Codex deliberately reuses one socket across
  // turns, so retain the presented credential and resolve it again before each
  // turn rather than freezing key/user policy at upgrade time.
  const authenticatedRawKey = apiKeyFromContext(c).key;
  const repo = getRepo();
  const session = createOpenAIResponsesWsSession(repo);
  const keepAliveIntervalMs = options.keepAliveIntervalMs ?? DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS;
  const maxTerminalResponseIds = options.maxTerminalResponseIds ?? MAX_TERMINAL_RESPONSE_IDS;

  let closed = false;
  const closeController = new AbortController();
  let activeAbortController: AbortController | undefined;
  let activeTurn: ActiveOpenAIResponsesWebSocketTurn | undefined;
  const terminalResponseIds = new Set<string>();
  let queue = Promise.resolve();

  // A Workers message callback cannot extend the completed upgrade fetch.
  // Register one lifetime promise while the upgrade can still call waitUntil.
  // Track the queue itself so close cannot finish the lifetime before the last
  // turn has handed off its dump and runtime drain tasks.
  const pendingWork = new Set<Promise<unknown>>();
  let sessionClosedResolve: (() => void) | undefined;
  const sessionClosed = new Promise<void>(resolve => { sessionClosedResolve = resolve; });
  const sessionScheduler: BackgroundScheduler = promise => {
    const tracked: Promise<unknown> = Promise.resolve(promise)
      .catch(err => console.error('[ws-background]', err))
      .finally(() => { pendingWork.delete(tracked); });
    pendingWork.add(tracked);
  };
  backgroundSchedulerFromContext(c)((async () => {
    await sessionClosed;
    while (pendingWork.size > 0) {
      await Promise.allSettled([...pendingWork]);
    }
  })());

  const closeActiveRequest = (): void => {
    closed = true;
    closeController.abort(new DOMException('WebSocket closed', 'AbortError'));
    activeAbortController?.abort(closeController.signal.reason);
    sessionClosedResolve?.();
  };

  return {
    onClose: closeActiveRequest,
    onError: closeActiveRequest,
    onMessage: (event, socket) => {
      const control = parseControlMessage(event.data);
      if (control !== undefined) {
        const handled = handleInterruptMessage(control, socket, activeTurn, terminalResponseIds, c, authenticatedRawKey);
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
              socket,
              repo,
              session,
              data: event.data,
              authenticatedRawKey,
              turn,
              isClosed: () => closed,
              closeSignal: closeController.signal,
              sessionScheduler,
              entry: options.entry,
              keepAliveIntervalMs,
            });
          } finally {
            abortController.abort();
            if (activeAbortController === abortController) activeAbortController = undefined;
            if (activeTurn === turn) activeTurn = undefined;
            if (turn.terminal) {
              rememberTerminalResponseId(terminalResponseIds, turn.responseId, maxTerminalResponseIds);
            }
          }
        })
        // Hono's onError never runs for callbacks fired off an open socket, so
        // serialize uncaught failures inline as the WebSocket error envelope.
        .catch(error => {
          if (!closed) sendError(socket, 500, serverErrorEnvelope(error));
        });
      sessionScheduler(queue);
    },
  };
};

const parseControlMessage = (data: unknown): InterruptMessage | undefined => {
  try {
    const message: unknown = JSON.parse(new TextDecoder().decode(wsDataToBytes(data)));
    return isJsonObject(message) && message.type === 'response.interrupt' ? message : undefined;
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof WebSocketClientMessageError) return undefined;
    throw error;
  }
};

// Codex sends this control frame only after `response.created`, targeting the
// observed response ID and requesting `discard_partial_items`.
// https://github.com/openai/codex/blob/12de0e395d3313bc564190d983cb4f5acf0be713/codex-rs/codex-api/src/endpoint/responses_websocket.rs#L688-L704
const handleInterruptMessage = async (
  message: InterruptMessage,
  socket: OpenAIResponsesWebSocketSocket,
  activeTurn: ActiveOpenAIResponsesWebSocketTurn | undefined,
  terminalResponseIds: ReadonlySet<string>,
  c: AuthedContext,
  authenticatedRawKey: string,
): Promise<void> => {
  const eventId = typeof message.event_id === 'string' ? message.event_id : undefined;
  if (!(await authenticateApiKey(c, authenticatedRawKey))) {
    sendError(socket, 401, {
      type: 'authentication_error',
      code: 'invalid_api_key',
      message: 'Invalid API key.',
    }, eventId);
    return;
  }
  if (typeof message.response_id !== 'string' || message.response_id.length === 0 || message.mode !== 'discard_partial_items') {
    sendError(socket, 400, {
      type: 'invalid_request_error',
      code: 'invalid_request_error',
      message: "response.interrupt requires response_id and mode='discard_partial_items'.",
    }, eventId);
    return;
  }
  if (terminalResponseIds.has(message.response_id)) return;
  if (activeTurn?.responseId === message.response_id && (activeTurn.interrupted || activeTurn.terminal)) return;
  if (activeTurn === undefined || activeTurn.responseId !== message.response_id || !activeTurn.created || activeTurn.requestInterrupt === undefined) {
    sendError(socket, 400, {
      type: 'invalid_request_error',
      code: 'response_not_found',
      message: 'The response to interrupt is not active on this connection.',
    }, eventId);
    return;
  }
  activeTurn.requestInterrupt(eventId);
};

interface HandleClientMessageInput {
  readonly c: AuthedContext;
  readonly socket: OpenAIResponsesWebSocketSocket;
  readonly repo: ReturnType<typeof getRepo>;
  readonly session: ReturnType<typeof createOpenAIResponsesWsSession>;
  readonly data: unknown;
  readonly authenticatedRawKey: string;
  readonly turn: ActiveOpenAIResponsesWebSocketTurn;
  readonly isClosed: () => boolean;
  readonly closeSignal: AbortSignal;
  readonly sessionScheduler: BackgroundScheduler;
  readonly entry?: OpenAIResponsesWebSocketEntry | undefined;
  readonly keepAliveIntervalMs: number;
}

const clearInterruptWarning = (turn: ActiveOpenAIResponsesWebSocketTurn): void => {
  if (turn.interruptWaitWarning !== undefined) {
    clearTimeout(turn.interruptWaitWarning);
    turn.interruptWaitWarning = undefined;
  }
};

const handleClientMessage = async (input: HandleClientMessageInput): Promise<void> => {
  const {
    c,
    socket,
    repo,
    session,
    data,
    authenticatedRawKey,
    turn,
    isClosed,
    closeSignal,
    sessionScheduler,
    keepAliveIntervalMs,
  } = input;

  const controller = turn.abortController;
  let eventId: string | undefined;
  let dump: DumpAccumulator | null = null;
  let evict = (): void => {};
  let terminalCommitted = false;
  let status = 500;
  let candidate: SelectedCandidate | undefined;
  let usage: Promise<UsageObservation> | undefined;

  const evictIfUncommitted = (): void => {
    if (!terminalCommitted) evict();
  };

  const fail = (failureStatus: number, error: Record<string, unknown>, retryAfter?: string): void => {
    status = failureStatus;
    evictIfUncommitted();
    sendError(socket, status, error, eventId, dump, retryAfter);
  };

  try {
    const bytes = wsDataToBytes(data);
    if (!await authenticateApiKey(c, authenticatedRawKey)) {
      fail(401, { type: 'authentication_error', code: 'invalid_api_key', message: 'Invalid API key.' });
      return;
    }
    if (isClosed()) return;

    const message = parseClientMessage(bytes);
    eventId = typeof message.event_id === 'string' ? message.event_id : undefined;
    const source = isJsonObject(message.response) ? message.response : message;
    const previous = source.previous_response_id;
    const apiKey = apiKeyFromContext(c);
    // https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/src/specifications/2026-04-24.mdx#L127
    evict = () => {
      if (message.type === 'response.create' && typeof previous === 'string') {
        session.evictSnapshot(apiKey.id, previous);
      }
    };

    const startedAt = Date.now();
    const request = c.req.raw;
    dump = openDumpAccumulator(c, 'WS', apiKey, { bytes, streamError: null }, sessionScheduler, true, undefined, repo);
    const services = createGatewayServices({
      repo,
      apiKey,
      subject: userFromContext(c),
      runtimeLocation: getRuntimeLocation(request),
      dump: dump ?? undefined,
      responsesStore: (at, store) => session.createStore(apiKey, at, store),
    });

    const entry = input.entry ?? getGatewayEntries().openaiResponsesWebSocketEntry;
    const host = createHostScope({ signal: controller.signal, waitUntil: sessionScheduler });
    const call = host.run(entry, {
      'http.headers': [...request.headers],
      'serve.startedAt': startedAt,
      'ws.message': message,
      'ws.responseId': turn.responseId,
    }, { services });

    let callRejected = false;
    let cursor: StreamCursor<OpenAIResponsesStreamEventEx, ProtocolStreamError> | undefined;
    let abortReason: unknown;

    try {
      let answer: Awaited<typeof call>;
      try {
        answer = await call;
      } catch (error) {
        callRejected = true;
        throw error;
      }

      candidate = answer.candidate;
      if (answer.usage !== undefined) {
        usage = host.read(answer.usage);
        sessionScheduler(usage.then(() => undefined));
      }
      if (isClosed()) {
        status = 499;
        dump?.failed('Responses WebSocket closed before delivery');
        return;
      }

      const { outcome } = answer;
      if (outcome.kind === 'error') {
        if (controller.signal.aborted) {
          status = 499;
          evictIfUncommitted();
          dump?.failed(controller.signal.reason);
          return;
        }
        const { http } = answer;
        const failureStatus = http === null || (http.status >= 200 && http.status < 300)
          ? (outcome.source === 'upstream' ? 502 : 500)
          : http.status;
        const retryAfter = http === null ? undefined : getHeader(http.headers, 'retry-after');
        fail(
          failureStatus,
          normalizeErrorBody(outcome.error, failureStatus),
          typeof retryAfter === 'string' ? retryAfter : undefined,
        );
        return;
      }

      cursor = host.read(outcome.stream);
      const sequence = createDownstreamSequence();
      const failures = createFailedTurnDelivery();
      const send = (event: OpenAIResponsesStreamEventEx): boolean =>
        sendJson(socket, sequence.renumber(event), eventId, dump);
      let streamed = false;
      let sawError = false;
      let terminal: OpenAIResponsesStreamEventEx | undefined;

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
            model: source.model,
            waitedMs: Date.now() - interruptRequestedAt,
          });
        }, INTERRUPT_UPSTREAM_ABORT_WARNING_MS);
        host.abort(call, new OpenAIResponsesInterruption());
      };

      while (!isClosed()) {
        if (closeSignal.aborted) break;
        const next = await nextWebSocketFrame(
          cursor.next(),
          closeSignal,
          () => !isClosed() && (!streamed || sendJson(socket, { type: KEEP_ALIVE_EVENT_TYPE, sequence_number: sequence.take() }, eventId, dump)),
          keepAliveIntervalMs,
          sessionScheduler,
        );
        if (turn.interrupted) clearInterruptWarning(turn);
        if (next.type === 'next-error') throw next.error;
        if (next.type === 'disconnected' || isClosed()) break;

        const item = next.result;
        if (item.done) {
          if (terminal === undefined) {
            if (sawError) {
              turn.terminal = true;
              evict();
              status = 500;
              return;
            }
            throw new Error(OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE);
          }
          const terminalFailed = isErrorTerminalEvent(terminal);
          const sent = send(terminal);
          turn.terminal = true;
          if (terminalFailed) {
            evict();
            status = 500;
            return;
          }
          if (!sent) {
            // Snapshot is already committed; do not evict on a close racing final delivery.
            status = 499;
            return;
          }
          status = 200;
          return;
        }

        if (!item.value.ok) {
          if (terminal !== undefined && !isErrorTerminalEvent(terminal)) {
            const sent = send(terminal);
            turn.terminal = true;
            status = sent ? 200 : 499;
            return;
          }
          if (controller.signal.aborted) {
            abortReason = controller.signal.reason;
            status = 499;
            evictIfUncommitted();
            dump?.failed(controller.signal.reason);
            turn.terminal = true;
            return;
          }
          const error = item.value.error;
          abortReason = error.cause;
          status = 500;
          evictIfUncommitted();
          const delivered = failures.frames(error);
          if (delivered.length === 0) fail(status, serverErrorEnvelope(error.cause));
          for (const { event, synthetic } of delivered) {
            if (!send(event)) break;
            if (synthetic) dump?.clientFrame(eventFrame(event));
          }
          turn.terminal = true;
          return;
        }

        const event = item.value.value;
        // WebSocket defines no frame after the terminal event; buffer the
        // terminal event until the generator finishes draining and ignore any
        // trailing non-error frames without breaking or evicting state.
        // https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/src/specifications/2026-04-24.mdx#L117
        if (terminal !== undefined) continue;

        if (isOpenAIResponsesTerminalEvent(event)) {
          terminal = event;
          turn.terminal = true;
          if (!isErrorTerminalEvent(event)) {
            terminalCommitted = true;
          }
          continue;
        }

        if (event.type === 'error') sawError = true;
        if (!send(event)) break;
        streamed = true;
        failures.observe(event);
        if (event.type === 'response.created') turn.created = true;
      }

      status = 499;
      if (!terminalCommitted) {
        evict();
        dump?.failed('Responses WebSocket closed before delivery');
      }
    } catch (error) {
      abortReason = error;
      throw error;
    } finally {
      cursor?.discard();
      if (!callRejected) {
        host.abort(call, abortReason).discard();
      }
      host.close();
    }
  } catch (error) {
    if (error instanceof WebSocketClientMessageError) {
      fail(400, { type: 'invalid_request_error', code: 'invalid_request_error', message: error.message });
      return;
    }
    dump?.failed(error);
    if (isClosed()) {
      evictIfUncommitted();
      console.error('[ws-turn]', error);
    } else {
      fail(500, serverErrorEnvelope(error));
    }
  } finally {
    turn.requestInterrupt = undefined;
    clearInterruptWarning(turn);
    if (dump !== null) {
      dump.finalize(
        status,
        [],
        candidate === undefined ? undefined : recordSelectedDumpMetadata(dump, candidate, usage),
      );
    }
  }
};

class WebSocketClientMessageError extends Error {}

const wsDataToBytes = (data: unknown): Uint8Array => {
  if (typeof data === 'string') return UTF8_ENCODER.encode(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  throw new WebSocketClientMessageError(`Unsupported WebSocket message data: ${typeof data}`);
};

const parseClientMessage = (bytes: Uint8Array): JsonObject => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new WebSocketClientMessageError(`WebSocket message must be valid JSON: ${error.message}`, { cause: error });
  }
  if (!isJsonObject(parsed)) {
    throw new WebSocketClientMessageError('WebSocket message must be a JSON object with a string type.');
  }
  return parsed;
};

type WebSocketFrame =
  | { readonly type: 'frame'; readonly result: IteratorResult<Result<OpenAIResponsesStreamEventEx, ProtocolStreamError>> }
  | { readonly type: 'next-error'; readonly error: unknown }
  | { readonly type: 'disconnected' };

const nextWebSocketFrame = async (
  read: Promise<IteratorResult<Result<OpenAIResponsesStreamEventEx, ProtocolStreamError>>>,
  closeSignal: AbortSignal,
  keepAlive: () => boolean,
  keepAliveIntervalMs: number,
  scheduler: BackgroundScheduler,
): Promise<WebSocketFrame> => {
  let wake: (() => void) | undefined;
  let value: WebSocketFrame | undefined;
  let exited = false;
  const settle = (result: WebSocketFrame): void => {
    if (value !== undefined) return;
    value = result;
    wake?.();
  };
  void read.then(
    result => settle({ type: 'frame', result }),
    error => {
      if (exited || value !== undefined) {
        scheduler(Promise.reject(error));
        return;
      }
      settle({ type: 'next-error', error });
    },
  );

  if (closeSignal.aborted) {
    exited = true;
    return { type: 'disconnected' };
  }

  const onClose = (): void => settle({ type: 'disconnected' });
  closeSignal.addEventListener('abort', onClose, { once: true });

  try {
    while (value === undefined) {
      if (closeSignal.aborted) return { type: 'disconnected' };
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, keepAliveIntervalMs);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      wake = undefined;
      if (value !== undefined) break;
      if (closeSignal.aborted) return { type: 'disconnected' };
      // Cloudflare can close idle connections. This extension follows the
      // session's first delivered event and takes one slot in its sequence.
      // https://developers.cloudflare.com/network/websockets/#idle-timeout
      if (!keepAlive()) return { type: 'disconnected' };
    }
    return value;
  } finally {
    exited = true;
    wake = undefined;
    closeSignal.removeEventListener('abort', onClose);
  }
};

interface DownstreamSequence {
  renumber(event: OpenAIResponsesStreamEventEx): OpenAIResponsesStreamEventEx;
  take(): number;
}

// A WebSocket turn shares one sequence space with the streaming-HTTP events it
// carries, so a keep-alive cannot sit outside that numbering: it takes a real
// slot and every later event is shifted past it. The number is always present
// and always numeric, because a resuming openai-python client compares it with
// `>` against its `starting_after` cursor and `None` there raises a TypeError.
// https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/src/specifications/2026-04-24.mdx#L117
// https://github.com/openai/openai-python/blob/3844843c277f42b0b18beaa58152cfda61df524a/src/openai/lib/streaming/responses/_responses.py#L59
//
// Upstream numbering is left untouched until the first keep-alive, and a
// keep-alive can only follow an event that already went out, so the slot it
// takes is always known.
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

const isResponseLifecycle = (event: OpenAIResponsesStreamEventEx): boolean =>
  event.type === 'response.queued' || event.type === 'response.created' || event.type === 'response.in_progress';

const createFailedTurnDelivery = () => {
  const lifecycle = new Set<OpenAIResponsesStreamEventEx['type']>();
  let structured = false;
  let next = 0;
  const number = (
    event: OpenAIResponsesStreamEventEx,
    sequenceNumber = event.sequence_number ?? next,
  ): OpenAIResponsesStreamEventEx => {
    next = Math.max(next, sequenceNumber + 1);
    return sequenceNumber === event.sequence_number ? event : { ...event, sequence_number: sequenceNumber };
  };
  return {
    observe(event: OpenAIResponsesStreamEventEx) {
      if (event.sequence_number !== undefined) next = Math.max(next, event.sequence_number + 1);
      if (isResponseLifecycle(event)) lifecycle.add(event.type);
      else if (event.type !== 'error') structured = true;
    },
    frames(error: ProtocolStreamError): { event: OpenAIResponsesStreamEventEx; synthetic: boolean }[] {
      const frames: { event: OpenAIResponsesStreamEventEx; synthetic: boolean }[] = [];
      const { notification, failed } = openAIResponsesFailureEvents(error);
      if (notification !== undefined) frames.push({ event: number(notification), synthetic: false });
      if (failed === undefined) return frames;

      // Short Responses streams can carry the rest of the lifecycle only in
      // their terminal resource. The error notification comes before expansion.
      if (structured || !isJsonObject(failed.response) || !Array.isArray(failed.response.output)) {
        frames.push({ event: number(failed), synthetic: false });
        return frames;
      }
      for (const { event } of openaiResponsesResultToEvents(failed.response, { terminal: 'response.failed' })) {
        if (lifecycle.has(event.type)) continue;
        frames.push({ event: number(event, next), synthetic: event.type !== 'response.failed' });
      }
      return frames;
    },
  };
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
  const source = isJsonObject(body) ? isJsonObject(body.error) ? body.error : body : {};
  const type = typeof source.type === 'string'
    ? source.type
    : status >= 500 ? 'server_error' : 'invalid_request_error';
  const message = typeof source.message === 'string'
    ? source.message
    : typeof body === 'string'
      ? body
      : `OpenAI Responses request failed with status ${status}.`;
  return {
    ...source,
    type,
    code: typeof source.code === 'string' ? source.code : type,
    message,
  };
};

// "WebSocket failures MUST be sent as a JSON `error` envelope with a `status`
// code and an `error.code`."
// https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/src/specifications/2026-04-24.mdx#L166
// The `WebSocketErrorEvent` schema requires `type`, `status`, and `error` and
// leaves the top level open, so `sendJson` may add `event_id` beside them.
// https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/schema/components/schemas/WebSocketErrorEvent.json#L47
const sendError = (
  socket: OpenAIResponsesWebSocketSocket,
  status: number,
  error: Record<string, unknown>,
  eventId?: string,
  dump?: DumpAccumulator | null,
  retryAfter?: string,
): void => {
  // Codex reads retry hints from the WS envelope after the HTTP upgrade.
  // https://github.com/openai/codex/blob/rust-v0.169.0/codex-rs/codex-api/src/endpoint/responses_websocket.rs#L756-L768
  const headers = retryAfter === undefined ? undefined : { 'retry-after': retryAfter };
  sendJson(socket, { type: 'error', status, error, headers }, eventId, dump);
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
