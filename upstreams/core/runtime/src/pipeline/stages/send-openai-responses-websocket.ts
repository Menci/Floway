import type {
  GracefulInterruptCallbacks,
  GracefulInterruptControl,
} from '../../graceful-interrupt.ts';
import { parseBufferedHttpBody, serializeHttpRequestBody } from '../../http/body.ts';
import { teeReplayableBody, type ReplayableBodyTee } from '../../http/send.ts';
import {
  abortedHttpTransportFailure,
  UpstreamContractError,
  type HttpCaptureRecorder,
  type HttpResponseHead,
  type HttpTransportFailure,
} from '../../http/types.ts';
import {
  WebSocketHandshakeRejectedError,
  WebSocketStaleConnectionError,
  type OutboundWebSocketHandle,
} from '../../outbound-websocket.ts';
import {
  abortedError,
  operationOk,
  transportError,
} from '../error.ts';
import {
  decodeOpenAIResponsesErrorBody,
  extractUpstreamResponseId,
  handshakeHeadersForFirstTurn,
  isTerminalFrameEvent,
  parseJsonObjectFrame,
  parsePreStreamErrorFrame,
} from '../lib/openai-responses-websocket.ts';
import {
  PROTOCOL_OPS,
  type OperationStreamError,
} from '../ops.ts';
import type { ProtocolOperationResult, UpstreamServices } from '../space.ts';
import {
  findHttpBodySourceError,
  HttpTransportError,
  isFailoverTransportError,
  isReplayableBody,
  WebSocketUpgradeRejectedError,
  type HttpHeaderLines,
  type ReplayableBody,
  type WebSocketMessage,
} from '@floway-dev/http';
import type { TextValue } from '@floway-dev/json-shared';
import {
  createStream,
  defineTerminal,
  err,
  getHeader,
  ok,
  optional,
  required,
  service,
  type HttpHeaders,
  type PickTypedSpec,
  type Result,
  type StageScope,
  type Stream,
  type TypedKeySpec,
} from '@floway-dev/pipeline';
import type { HttpRequestBody } from '@floway-dev/protocols/common';
import {
  isOpenAIResponsesStreamEvent,
  normalizeOpenAIResponsesStreamEvents,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesStreamEventEx,
  type ParsedOpenAIResponsesEventFrame,
} from '@floway-dev/protocols/openai-responses';
import type { UpstreamModel, UpstreamSnapshot } from '@floway-dev/upstream-shared';

const utf8Encoder = new TextEncoder();

export interface OpenAIResponsesWebSocketRequest {
  readonly url: string;
  readonly headers: HttpHeaders;
  readonly message: HttpRequestBody;
}

export type WebSocketControlEventHandler = (event: Record<string, unknown>) => boolean;

export type OpenAIResponsesWebSocketBuildInput<
  ExtraNeeds extends TypedKeySpec = Record<never, never>,
> = {
  readonly upstream: UpstreamSnapshot;
  readonly model: UpstreamModel;
  readonly payload: CanonicalOpenAIResponsesPayload<TextValue>;
  readonly headers: HttpHeaders;
} & PickTypedSpec<ExtraNeeds>;

export interface SendOpenAIResponsesWebSocketStageOptions<
  ExtraNeeds extends TypedKeySpec = Record<never, never>,
> {
  readonly name?: string;
  readonly needs?: ExtraNeeds;
  readonly build: (input: OpenAIResponsesWebSocketBuildInput<ExtraNeeds>) => OpenAIResponsesWebSocketRequest;
  readonly resolveMaxMessageBytes?: (responseHeaders: HttpHeaderLines) => number | null;
  /**
   * Eagerly construct a per-turn control-event handler (capture only scalars
   * and service handles — never request payloads). Returning `true` consumes a
   * vendor-specific non-protocol frame (e.g. `codex.rate_limits`) without
   * emitting it into the Responses stream.
   */
  readonly createControlEventHandler?: (
    input: { readonly upstream: UpstreamSnapshot },
    scope: StageScope<UpstreamServices>,
  ) => WebSocketControlEventHandler | null;
  /**
   * Whether this upstream honors OpenAI Responses WebSocket `response.interrupt`
   * (`mode: 'discard_partial_items'`) to stop an in-flight turn without tearing
   * down the socket. Defaults to `false` so upstreams without support fall back
   * to hard cancellation immediately instead of waiting out an ACK timeout.
   */
  readonly supportsGracefulInterrupt?: boolean;
}

// Module-level stream wrapper isolates the streaming closure from `execute` so
// request payloads remain eligible for GC as soon as the stage returns.
// Parses each WebSocket text frame strictly once and feeds it straight into
// `normalizeOpenAIResponsesStreamEvents`.
const createOpenAIResponsesWebSocketEventStream = (
  scope: StageScope<UpstreamServices>,
  handle: OutboundWebSocketHandle,
  reader: ReadableStreamDefaultReader<WebSocketMessage>,
  firstFrame: ParsedOpenAIResponsesEventFrame,
  firstIsTerminal: boolean,
  controlEventHandler: WebSocketControlEventHandler | null,
  gracefulInterrupt: GracefulInterruptControl | null,
  recorder: HttpCaptureRecorder | undefined,
): Stream<OpenAIResponsesStreamEventEx, OperationStreamError> => {
  let readerReleased = false;
  const releaseReader = (): void => {
    if (readerReleased) return;
    readerReleased = true;
    try {
      reader.releaseLock();
    } catch {
      // Lock already released.
    }
  };

  return createStream<Result<OpenAIResponsesStreamEventEx, OperationStreamError>>(scope, producer => {
    const rawFrames = (async function* (): AsyncGenerator<
      Result<ParsedOpenAIResponsesEventFrame, OperationStreamError>,
      void,
      void
    > {
      let recorderTerminated = false;
      const terminateRecorderCancel = (reason?: unknown): void => {
        if (recorderTerminated) return;
        recorderTerminated = true;
        recorder?.cancel(reason);
      };

      let reachedTerminal = false;
      let discardedByAbort = false;
      let upstreamResponseId = extractUpstreamResponseId(firstFrame.event);
      let unregisterGracefulInterrupt: (() => void) | null = null;
      const interruptState: {
        callbacks: GracefulInterruptCallbacks | null;
        sent: boolean;
        awaitingAck: boolean;
        unmatchedFrame: boolean;
      } = {
        callbacks: null,
        sent: false,
        awaitingAck: false,
        unmatchedFrame: false,
      };

      const clearGracefulRegistration = (): void => {
        const unregister = unregisterGracefulInterrupt;
        unregisterGracefulInterrupt = null;
        unregister?.();
      };

      const registerGracefulInterruptIfReady = (): void => {
        if (
          gracefulInterrupt === null
          || unregisterGracefulInterrupt !== null
          || upstreamResponseId === null
          || firstIsTerminal
          || reachedTerminal
          || interruptState.sent
          || discardedByAbort
          || producer.signal.aborted
        ) {
          return;
        }
        unregisterGracefulInterrupt = gracefulInterrupt.register(callbacks => {
          if (
            interruptState.sent
            || reachedTerminal
            || discardedByAbort
            || producer.signal.aborted
            || upstreamResponseId === null
          ) {
            callbacks.onRejected();
            return;
          }
          interruptState.sent = true;
          interruptState.awaitingAck = true;
          interruptState.callbacks = callbacks;
          // https://github.com/openai/codex/blob/12de0e395d3313bc564190d983cb4f5acf0be713/codex-rs/codex-api/src/endpoint/responses_websocket.rs#L697-L709
          const interruptFrame = JSON.stringify({
            type: 'response.interrupt',
            response_id: upstreamResponseId,
            mode: 'discard_partial_items',
          });
          void handle.connection.sendText(interruptFrame, { signal: producer.signal }).catch(() => {
            if (!reachedTerminal && !discardedByAbort && !producer.signal.aborted) {
              interruptState.awaitingAck = false;
              const cb = interruptState.callbacks;
              interruptState.callbacks = null;
              cb?.onRejected();
            }
          });
        });
      };

      const onAbort = (): void => {
        discardedByAbort = true;
        clearGracefulRegistration();
        // Aborting mid-turn leaves unread upstream events in flight on the
        // socket; tear it down so the next turn never reads stale frames.
        void handle.discard(producer.signal.reason).catch(() => {});
      };

      if (producer.signal.aborted) {
        discardedByAbort = true;
        terminateRecorderCancel(producer.signal.reason);
        releaseReader();
        await handle.discard(producer.signal.reason).catch(() => {});
        yield err(abortedHttpTransportFailure(producer.signal));
        return;
      }

      producer.signal.addEventListener('abort', onAbort, { once: true });

      try {
        if (recorder !== undefined) {
          recorder.recordChunk(utf8Encoder.encode(`${firstFrame.raw}\n`));
        }
        if (firstIsTerminal) {
          reachedTerminal = true;
          recorderTerminated = true;
          recorder?.finish();
          yield ok(firstFrame);
          return;
        }
        registerGracefulInterruptIfReady();
        yield ok(firstFrame);

        while (true) {
          let step: ReadableStreamReadResult<WebSocketMessage>;
          try {
            step = await reader.read();
          } catch (error) {
            if (discardedByAbort || producer.signal.aborted) {
              discardedByAbort = true;
              terminateRecorderCancel(producer.signal.reason);
              yield err(abortedHttpTransportFailure(producer.signal));
              return;
            }
            recorderTerminated = true;
            recorder?.fail(error);
            const failure: HttpTransportFailure = {
              kind: 'transport',
              error: error instanceof Error ? error : new HttpTransportError(error),
            };
            yield err({ kind: 'transport', error: failure });
            return;
          }

          if (step.done) {
            if (discardedByAbort || producer.signal.aborted) {
              terminateRecorderCancel(producer.signal.reason);
              yield err(abortedHttpTransportFailure(producer.signal));
              return;
            }
            const closeInfo = handle.connection.closeInfo;
            const eofErr = new HttpTransportError(
              new Error(
                closeInfo !== null
                  ? `Upstream WebSocket closed before terminal event (code ${closeInfo.code}${closeInfo.reason ? `: ${closeInfo.reason}` : ''})`
                  : 'Upstream WebSocket closed before terminal event',
              ),
            );
            recorderTerminated = true;
            recorder?.fail(eofErr);
            yield err({ kind: 'transport', error: { kind: 'transport', error: eofErr } });
            return;
          }

          const message = step.value;
          if (message.kind !== 'text') {
            const binaryErr = new UpstreamContractError(
              'Upstream WebSocket emitted unexpected binary frame',
              { status: 200, contentType: 'application/json', bodySnippet: '<binary>', headers: [] },
            );
            recorderTerminated = true;
            recorder?.fail(binaryErr);
            yield err({ kind: 'transport', error: { kind: 'transport', error: binaryErr } });
            return;
          }

          const parsedResult = parseJsonObjectFrame(message.text);
          if (!parsedResult.ok) {
            if (discardedByAbort || producer.signal.aborted) {
              terminateRecorderCancel(producer.signal.reason);
              yield err(abortedHttpTransportFailure(producer.signal));
              return;
            }
            const parseErr = parsedResult.error;
            recorderTerminated = true;
            recorder?.fail(new Error(parseErr.message));
            yield err({
              kind: 'parse',
              message: parseErr.message,
              raw: message.text,
              ...(parseErr.cause === undefined ? {} : { cause: parseErr.cause }),
            });
            return;
          }

          const parsed = parsedResult.value;
          if (parsed.type === 'ping') continue;

          if (parsed.type === 'response.interrupt.accepted' || parsed.type === 'response.interrupt.failed') {
            if (recorder !== undefined) {
              recorder.recordChunk(utf8Encoder.encode(`${message.text}\n`));
            }
            const ackResponseId = typeof parsed.response_id === 'string' ? parsed.response_id : null;
            const cb = interruptState.callbacks;
            interruptState.callbacks = null;
            if (!interruptState.awaitingAck || ackResponseId !== upstreamResponseId) {
              interruptState.unmatchedFrame = true;
              cb?.onRejected();
              if (discardedByAbort || producer.signal.aborted) {
                terminateRecorderCancel(producer.signal.reason);
                yield err(abortedHttpTransportFailure(producer.signal));
                return;
              }
              continue;
            }
            interruptState.awaitingAck = false;
            if (parsed.type === 'response.interrupt.failed') {
              cb?.onRejected();
              if (discardedByAbort || producer.signal.aborted) {
                terminateRecorderCancel(producer.signal.reason);
                yield err(abortedHttpTransportFailure(producer.signal));
                return;
              }
              continue;
            }
            cb?.onAccepted();
            continue;
          }

          if (upstreamResponseId === null) {
            const seenId = extractUpstreamResponseId(parsed);
            if (seenId !== null) {
              upstreamResponseId = seenId;
              registerGracefulInterruptIfReady();
            }
          }

          if (controlEventHandler?.(parsed) === true) continue;

          if (!isOpenAIResponsesStreamEvent(parsed)) {
            const missingTypeMessage = 'Malformed upstream OpenAI Responses WebSocket event: missing string "type"';
            recorderTerminated = true;
            recorder?.fail(new Error(missingTypeMessage));
            yield err({
              kind: 'parse',
              message: missingTypeMessage,
              raw: message.text,
            });
            return;
          }

          if (recorder !== undefined) {
            recorder.recordChunk(utf8Encoder.encode(`${message.text}\n`));
          }
          const isTerminal = isTerminalFrameEvent(parsed);
          if (isTerminal) {
            reachedTerminal = true;
            clearGracefulRegistration();
            interruptState.callbacks = null;
            recorderTerminated = true;
            recorder?.finish();
          }
          yield ok({
            event: parsed,
            raw: message.text,
          });
          if (isTerminal) return;
        }
      } finally {
        producer.signal.removeEventListener('abort', onAbort);
        clearGracefulRegistration();
        interruptState.callbacks = null;
        if (!recorderTerminated) {
          terminateRecorderCancel(discardedByAbort ? producer.signal.reason : undefined);
        }
        releaseReader();
        if (!reachedTerminal || interruptState.awaitingAck || interruptState.unmatchedFrame) {
          const discardReason = discardedByAbort
            ? producer.signal.reason
            : interruptState.awaitingAck
              ? 'terminal event arrived with unacknowledged response.interrupt in flight'
              : interruptState.unmatchedFrame
                ? 'upstream emitted unexpected response.interrupt acknowledgement'
                : 'stream terminated before terminal event';
          await handle.discard(discardReason).catch(() => {});
        }
      }
    })();

    return normalizeOpenAIResponsesStreamEvents(rawFrames, { signal: producer.signal });
  }, {
    onDisposeUnopened: () => {
      const reason = scope.signal.aborted ? scope.signal.reason : 'unopened websocket response disposed';
      recorder?.cancel(reason);
      releaseReader();
      return handle.discard(reason).catch(() => {});
    },
  });
};

const readFirstMessageWithAbort = async (
  reader: ReadableStreamDefaultReader<WebSocketMessage>,
  handle: OutboundWebSocketHandle,
  signal: AbortSignal,
): Promise<ReadableStreamReadResult<WebSocketMessage>> => {
  if (signal.aborted) {
    throw signal.reason ?? new DOMException('Aborted', 'AbortError');
  }
  const onAbort = (): void => {
    void handle.discard(signal.reason).catch(() => {});
  };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await reader.read();
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
};

// Protocol-owned OpenAI Responses WebSocket turn terminal.
// Drives the opaque `UpstreamServices.ws` slot directly through the OpenAI
// Responses half-duplex turn state machine (1 `response.create` frame -> event
// stream until terminal) with single-pass JSON parsing.
export const createSendOpenAIResponsesWebSocketStage = <
  const ExtraNeeds extends TypedKeySpec = Record<never, never>,
>(
  options: SendOpenAIResponsesWebSocketStageOptions<ExtraNeeds>,
) => {
  const stageName = options.name ?? `upstream:${PROTOCOL_OPS.openaiResponses.slug}:send-ws`;
  const extraNeedKeys = options.needs === undefined ? [] : Object.keys(options.needs);

  const baseNeeds = {
    upstream: required<UpstreamSnapshot>(),
    model: required<UpstreamModel>(),
    payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
    'outbound.http.headers': optional<HttpHeaders>(),
    'outbound.ws.connectionKey': required<string>(),
  };
  const needs = (options.needs === undefined
    ? baseNeeds
    : { ...baseNeeds, ...options.needs }) as typeof baseNeeds & ExtraNeeds;

  return defineTerminal({
    name: stageName,
    services: service<UpstreamServices>(),
    request: needs,
    response: {
      response: required<ProtocolOperationResult<'openaiResponses'>>(),
      'outbound.dialStartedAt': optional<number>(),
    },
    execute: async (req, scope) => {
      if (scope.signal.aborted) {
        return { response: abortedError(scope.signal) };
      }

      const wsService = scope.services.ws;
      if (wsService === undefined) {
        throw new Error(`Stage "${stageName}" requires UpstreamServices.ws`);
      }

      const reqRecord = req as Record<string, unknown>;
      const upstream = reqRecord.upstream as UpstreamSnapshot;
      const model = reqRecord.model as UpstreamModel;
      const payload = reqRecord.payload as CanonicalOpenAIResponsesPayload<TextValue>;
      const inboundHeaders = (reqRecord['outbound.http.headers'] as HttpHeaders | undefined) ?? [];
      const connectionKey = reqRecord['outbound.ws.connectionKey'] as string;

      const extraFields: Record<string, unknown> = {};
      for (const key of extraNeedKeys) {
        if (Object.hasOwn(reqRecord, key)) {
          extraFields[key] = reqRecord[key];
        }
      }

      const built = options.build({
        upstream,
        model,
        payload,
        headers: inboundHeaders,
        ...extraFields,
      } as OpenAIResponsesWebSocketBuildInput<ExtraNeeds>);
      const { url, headers, message: messageBody } = built;

      const controlEventHandler = options.createControlEventHandler?.({ upstream }, scope) ?? null;

      const serialized = serializeHttpRequestBody(messageBody, headers, scope.services.fileStore);
      if (serialized.body === undefined) {
        throw new Error(`Stage "${stageName}" requires a serialized WebSocket request payload`);
      }

      const bodyByteLength = isReplayableBody(serialized.body)
        ? serialized.body.contentLength
        : serialized.body.byteLength;

      let wireBody: ReplayableBody | Uint8Array = serialized.body;
      let recorder: HttpCaptureRecorder | undefined;
      let bodyTee: ReplayableBodyTee | undefined;
      if (scope.services.http.capture !== undefined) {
        let captureBody: Uint8Array | ReadableStream<Uint8Array>;
        if (isReplayableBody(serialized.body)) {
          bodyTee = teeReplayableBody(serialized.body);
          wireBody = bodyTee.wireBody;
          captureBody = bodyTee.captureBody;
        } else {
          captureBody = serialized.body;
        }
        recorder = scope.services.http.capture({
          upstreamId: upstream.id,
          url,
          method: 'WS',
          headers,
          body: captureBody,
        });
        bodyTee?.onCaptureAttached();
      }

      const dialStartedAt = performance.now();
      let handle: OutboundWebSocketHandle;
      try {
        handle = await wsService.acquire({
          upstream,
          connectionKey,
          url,
          headers,
          signal: scope.signal,
        });
      } catch (error) {
        if (scope.signal.aborted) {
          bodyTee?.abortCapture();
          recorder?.cancel(scope.signal.reason);
          return {
            response: err(abortedHttpTransportFailure(scope.signal, error)),
            'outbound.dialStartedAt': dialStartedAt,
          };
        }
        if (error instanceof WebSocketUpgradeRejectedError) {
          bodyTee?.detachUnpulledWire();
          const rejectHeaders: HttpHeaders = error.headers;
          const rejectHead: HttpResponseHead = { status: error.status, headers: rejectHeaders };
          recorder?.recordResponse(rejectHead);
          if (error.body.byteLength > 0) recorder?.recordChunk(error.body);
          recorder?.finish();

          // Surface 401 and 429 as decoded protocol/raw errors so upstream
          // auth refresh, quota capture, and failover see exact status/headers.
          if (error.status === 401 || error.status === 429) {
            const contentType = getHeader(rejectHead.headers, 'content-type') ?? null;
            return {
              response: decodeOpenAIResponsesErrorBody(
                rejectHead,
                parseBufferedHttpBody(error.body, contentType),
              ),
              'outbound.dialStartedAt': dialStartedAt,
            };
          }

          return {
            response: transportError(new WebSocketHandshakeRejectedError({
              status: error.status,
              statusText: error.statusText,
              headers: rejectHeaders,
              body: error.body,
              cause: error,
            })),
            'outbound.dialStartedAt': dialStartedAt,
          };
        }

        bodyTee?.detachWire();
        recorder?.fail(error);
        if (isFailoverTransportError(error)) {
          return {
            response: transportError(error),
            'outbound.dialStartedAt': dialStartedAt,
          };
        }
        throw error;
      }

      // Check server-advertised message size cap before transmitting any bytes
      // so oversized payloads fall back to HTTP without tearing down the live WS.
      const maxMessageBytes = options.resolveMaxMessageBytes?.(handle.connection.responseHeaders) ?? null;
      if (maxMessageBytes !== null && bodyByteLength > maxMessageBytes) {
        bodyTee?.detachUnpulledWire();
        const errorPayload = {
          type: 'error',
          status: 400,
          error: {
            type: 'invalid_request_error',
            code: 'websocket_message_too_large',
            message: `WebSocket request payload (${bodyByteLength} bytes) exceeds server limit (${maxMessageBytes} bytes).`,
          },
        };
        const errorHead: HttpResponseHead = {
          status: 400,
          headers: [['content-type', 'application/json']],
        };
        if (recorder !== undefined) {
          recorder.recordResponse(errorHead);
          recorder.recordChunk(utf8Encoder.encode(JSON.stringify(errorPayload)));
          recorder.finish();
        }
        return {
          response: decodeOpenAIResponsesErrorBody(errorHead, { kind: 'json', value: errorPayload }),
          'outbound.dialStartedAt': dialStartedAt,
        };
      }

      try {
        const sendPayload = isReplayableBody(wireBody)
          ? wireBody
          : new TextDecoder('utf-8', { fatal: false }).decode(wireBody);
        await handle.connection.sendText(sendPayload, { signal: scope.signal });
      } catch (error) {
        if (scope.signal.aborted) {
          bodyTee?.abortCapture();
          recorder?.cancel(scope.signal.reason);
          await handle.discard(scope.signal.reason).catch(() => {});
          return {
            response: err(abortedHttpTransportFailure(scope.signal, error)),
            'outbound.dialStartedAt': dialStartedAt,
          };
        }
        const bodySourceError = findHttpBodySourceError(error);
        if (bodySourceError !== null) {
          bodyTee?.failCapture(bodySourceError);
          recorder?.fail(bodySourceError);
          await handle.discard(bodySourceError).catch(() => {});
          throw bodySourceError;
        }
        bodyTee?.detachWire();
        recorder?.fail(error);
        await handle.discard(error).catch(() => {});
        const transportErr = handle.reused
          ? new WebSocketStaleConnectionError(
              error instanceof Error ? error.message : String(error),
              error,
            )
          : (error instanceof Error ? error : new HttpTransportError(error));
        return {
          response: transportError(transportErr),
          'outbound.dialStartedAt': dialStartedAt,
        };
      }

      bodyTee?.detachUnpulledWire();

      const reader = handle.connection.readable.getReader();
      let released = false;
      const releaseReader = (): void => {
        if (released) return;
        released = true;
        try {
          reader.releaseLock();
        } catch {
          // Already released.
        }
      };

      try {
        while (true) {
          let step: ReadableStreamReadResult<WebSocketMessage>;
          try {
            step = await readFirstMessageWithAbort(reader, handle, scope.signal);
          } catch (error) {
            releaseReader();
            await handle.discard(error).catch(() => {});
            if (scope.signal.aborted) {
              recorder?.cancel(scope.signal.reason);
              return {
                response: err(abortedHttpTransportFailure(scope.signal, error)),
                'outbound.dialStartedAt': dialStartedAt,
              };
            }
            recorder?.fail(error);
            const transportErr = handle.reused
              ? new WebSocketStaleConnectionError(
                  error instanceof Error ? error.message : String(error),
                  error,
                )
              : (error instanceof Error ? error : new HttpTransportError(error));
            return {
              response: transportError(transportErr),
              'outbound.dialStartedAt': dialStartedAt,
            };
          }

          if (step.done) {
            releaseReader();
            await handle.discard('upstream websocket closed before first response event').catch(() => {});
            if (scope.signal.aborted) {
              recorder?.cancel(scope.signal.reason);
              return {
                response: err(abortedHttpTransportFailure(scope.signal)),
                'outbound.dialStartedAt': dialStartedAt,
              };
            }
            const closeInfo = handle.connection.closeInfo;
            const message = closeInfo !== null
              ? `Upstream WebSocket closed before first response event (code ${closeInfo.code}${closeInfo.reason ? `: ${closeInfo.reason}` : ''})`
              : 'Upstream WebSocket closed before first response event';
            const eofErr = handle.reused
              ? new WebSocketStaleConnectionError(message)
              : new HttpTransportError(new Error(message));
            recorder?.fail(eofErr);
            return {
              response: transportError(eofErr),
              'outbound.dialStartedAt': dialStartedAt,
            };
          }

          const message = step.value;
          if (message.kind !== 'text') {
            releaseReader();
            const binaryErr = new UpstreamContractError(
              'Upstream WebSocket emitted unexpected binary frame before first response event',
              { status: 200, contentType: 'application/json', bodySnippet: '<binary>', headers: [] },
            );
            recorder?.fail(binaryErr);
            await handle.discard(binaryErr).catch(() => {});
            return {
              response: transportError(binaryErr),
              'outbound.dialStartedAt': dialStartedAt,
            };
          }

          const parsedResult = parseJsonObjectFrame(message.text);
          if (!parsedResult.ok) {
            releaseReader();
            const contractErr = new UpstreamContractError(
              parsedResult.error.message,
              { status: 200, contentType: 'application/json', bodySnippet: message.text.slice(0, 1024), headers: [] },
            );
            recorder?.fail(contractErr);
            await handle.discard(contractErr).catch(() => {});
            return {
              response: transportError(contractErr),
              'outbound.dialStartedAt': dialStartedAt,
            };
          }

          const parsed = parsedResult.value;
          if (parsed.type === 'ping') continue;

          if (parsed.type === 'error') {
            releaseReader();
            const errorFrame = parsePreStreamErrorFrame(parsed, message.text);
            // A 401 error on an open socket invalidates the authenticated
            // handshake; tear down the socket so an outer 401 refresh retry
            // reconnects with the refreshed Authorization header.
            if (errorFrame.head.status === 401) {
              await handle.discard('upstream websocket returned 401').catch(() => {});
            }
            if (recorder !== undefined) {
              recorder.recordResponse(errorFrame.head);
              if (errorFrame.captureText.length > 0) {
                recorder.recordChunk(utf8Encoder.encode(errorFrame.captureText));
              }
              recorder.finish();
            }
            return {
              response: decodeOpenAIResponsesErrorBody(errorFrame.head, errorFrame.body),
              'outbound.dialStartedAt': dialStartedAt,
            };
          }

          if (controlEventHandler?.(parsed) === true) {
            continue;
          }

          if (!isOpenAIResponsesStreamEvent(parsed)) {
            releaseReader();
            const contractErr = new UpstreamContractError(
              'Malformed upstream OpenAI Responses WebSocket event: missing string "type"',
              { status: 200, contentType: 'application/json', bodySnippet: message.text.slice(0, 1024), headers: [] },
            );
            recorder?.fail(contractErr);
            await handle.discard(contractErr).catch(() => {});
            return {
              response: transportError(contractErr),
              'outbound.dialStartedAt': dialStartedAt,
            };
          }

          // First protocol stream event arrived: transfer `reader` custody
          // into the event stream.
          const head: HttpResponseHead = {
            status: 200,
            headers: handle.reused
              ? []
              : handshakeHeadersForFirstTurn(handle.connection.responseHeaders),
          };
          recorder?.recordResponse(head);
          const firstIsTerminal = isTerminalFrameEvent(parsed);
          released = true; // Ownership transferred to stream wrapper.
          const stream = createOpenAIResponsesWebSocketEventStream(
            scope,
            handle,
            reader,
            {
              event: parsed,
              raw: message.text,
            },
            firstIsTerminal,
            controlEventHandler,
            options.supportsGracefulInterrupt === true ? (scope.services.gracefulInterrupt ?? null) : null,
            recorder,
          );
          return {
            response: operationOk(head, stream),
            'outbound.dialStartedAt': dialStartedAt,
          };
        }
      } catch (error) {
        releaseReader();
        await handle.discard(error).catch(() => {});
        throw error;
      }
    },
  });
};
