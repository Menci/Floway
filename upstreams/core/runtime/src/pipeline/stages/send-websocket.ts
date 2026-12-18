import {
  WebSocketHandshakeRejectedError,
  WebSocketStaleConnectionError,
  type EgressWebSocketHandle,
} from '../../egress-websocket.ts';
import { serializeHttpRequestBody } from '../../http/body.ts';
import { teeReplayableBody, type ReplayableBodyTee } from '../../http/send.ts';
import {
  abortedHttpTransportFailure,
  UpstreamContractError,
  type HttpCaptureRecorder,
  type HttpResponseHead,
  type HttpTransportFailure,
} from '../../http/types.ts';
import type { OutboundHttpRawResponse } from '../http.ts';
import type { UpstreamServices } from '../space.ts';
import {
  findHttpBodySourceError,
  HttpTransportError,
  isFailoverTransportError,
  isReplayableBody,
  WebSocketUpgradeRejectedError,
  type HttpHeaderLines,
  type ReplayableBody,
  type WebSocketClientMessage,
} from '@floway-dev/http';
import { isJsonObject } from '@floway-dev/json-shared';
import {
  carryResources,
  createStream,
  defineTerminal,
  err,
  ok,
  optional,
  required,
  service,
  setHeader,
  type HttpHeaderEntry,
  type HttpHeaders,
  type PickTypedSpec,
  type Result,
  type StageScope,
  type Stream,
  type TypedKeySpec,
} from '@floway-dev/pipeline';
import type { HttpRequestBody } from '@floway-dev/protocols/common';
import type { UpstreamSnapshot } from '@floway-dev/upstream-shared';

const utf8Encoder = new TextEncoder();

// RFC 6455 / HTTP hop-by-hop response headers from the 101 upgrade handshake
// that must not leak onto the synthesized 200 text/event-stream head.
const UPGRADE_HANDSHAKE_STRIPPED_RESPONSE_HEADERS = new Set([
  'connection',
  'content-encoding',
  'content-length',
  'content-type',
  'keep-alive',
  'sec-websocket-accept',
  'sec-websocket-extensions',
  'sec-websocket-protocol',
  'transfer-encoding',
  'upgrade',
]);

export type WebSocketControlEventHandler = (
  event: Record<string, unknown>,
  rawText: string,
) => boolean;

export type SendWebSocketInput<
  ExtraNeeds extends TypedKeySpec = Record<never, never>,
> = {
  readonly upstream: UpstreamSnapshot;
  readonly url: string;
  readonly method: string;
  readonly headers: HttpHeaders;
} & PickTypedSpec<ExtraNeeds>;

export interface SendWebSocketStageOptions<
  ExtraNeeds extends TypedKeySpec = Record<never, never>,
> {
  readonly name?: string;
  readonly needs?: ExtraNeeds;
  readonly resolveConnectionKey: (input: SendWebSocketInput<ExtraNeeds>) => string;
  readonly resolveMaxMessageBytes?: (responseHeaders: HttpHeaderLines) => number | null;
  /**
   * Eagerly construct a per-turn control-event handler (capture only scalars
   * and service handles — never request payloads). Returning `true` consumes a
   * vendor-specific non-protocol frame (e.g. `codex.rate_limits`) without
   * emitting it into the synthesized SSE stream.
   */
  readonly createControlEventHandler?: (
    input: SendWebSocketInput<ExtraNeeds>,
    scope: StageScope<UpstreamServices>,
  ) => WebSocketControlEventHandler | null;
  readonly isTerminalEvent?: (type: string) => boolean;
}

const defaultIsTerminalEvent = (type: string): boolean =>
  type === 'response.completed'
  || type === 'response.incomplete'
  || type === 'response.failed'
  || type === 'error';

const extractJsonRecordHeaders = (value: unknown): [string, string][] => {
  if (!isJsonObject(value)) return [];
  const out: [string, string][] = [];
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw === 'string') {
      out.push([key, raw]);
    } else if (typeof raw === 'number' || typeof raw === 'boolean') {
      out.push([key, String(raw)]);
    } else if (Array.isArray(raw)) {
      for (const item of raw) {
        if (typeof item === 'string') out.push([key, item]);
      }
    }
  }
  return out;
};

const inferErrorStatusFromCode = (code: string | null): number | null => {
  if (code === null) return null;
  if (
    code === 'previous_response_not_found'
    || code === 'websocket_connection_limit_reached'
    || code === 'websocket_message_too_large'
    || code === 'invalid_request_error'
    || code === 'unsupported_parameter'
  ) {
    return 400;
  }
  if (code === 'rate_limit_exceeded') return 429;
  return null;
};

const parsePreStreamErrorFrame = (
  parsed: Record<string, unknown>,
  rawText: string,
): { readonly head: HttpResponseHead; readonly bytes: Uint8Array } => {
  const nestedError = isJsonObject(parsed.error) ? parsed.error : null;
  const code = typeof nestedError?.code === 'string'
    ? nestedError.code
    : typeof parsed.code === 'string'
      ? parsed.code
      : null;

  const rawStatus = typeof parsed.status === 'number'
    ? parsed.status
    : typeof parsed.status_code === 'number'
      ? parsed.status_code
      : null;
  const status = rawStatus !== null && Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599
    ? rawStatus
    : (inferErrorStatusFromCode(code) ?? 500);

  const rawHeaders: [string, string][] = [
    ...extractJsonRecordHeaders(parsed.headers),
    ...extractJsonRecordHeaders(nestedError?.headers),
  ];
  let headers: HttpHeaders = rawHeaders;
  headers = setHeader(headers, 'content-type', 'application/json');

  let bodyText = rawText;
  if (nestedError !== null && typeof nestedError.message !== 'string') {
    bodyText = JSON.stringify({
      ...parsed,
      error: { ...nestedError, message: code ?? 'WebSocket request failed' },
    });
  } else if (nestedError === null && typeof parsed.message !== 'string') {
    bodyText = JSON.stringify({
      ...parsed,
      message: code ?? 'WebSocket request failed',
    });
  }

  return {
    head: { status, headers },
    bytes: utf8Encoder.encode(bodyText),
  };
};

const handshakeHeadersForFirstTurn = (responseHeaders: HttpHeaderLines): HttpHeaders => {
  const entries: HttpHeaderEntry[] = [];
  for (const [name, value] of responseHeaders) {
    if (UPGRADE_HANDSHAKE_STRIPPED_RESPONSE_HEADERS.has(name.toLowerCase())) continue;
    entries.push([name, value]);
  }
  entries.push(['content-type', 'text/event-stream']);
  return entries;
};

const encodeSseDataChunk = (rawText: string): Uint8Array =>
  utf8Encoder.encode(`data: ${rawText}\n\n`);

const singleBytesStream = (
  scope: StageScope<UpstreamServices>,
  bytes: Uint8Array,
): Stream<Uint8Array, HttpTransportFailure> =>
  createStream<Result<Uint8Array, HttpTransportFailure>>(scope, producer => (async function* () {
    if (producer.signal.aborted) {
      yield err(abortedHttpTransportFailure(producer.signal));
      return;
    }
    if (bytes.byteLength > 0) {
      yield ok(bytes);
    }
  })());

const tryParseJsonObject = (text: string): Record<string, unknown> | null => {
  try {
    const parsed = JSON.parse(text) as unknown;
    return isJsonObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

// Module-level stream wrapper isolates the streaming closure from `execute` so
// request payloads remain eligible for GC as soon as the stage returns.
const createWebSocketSseBodyStream = (
  scope: StageScope<UpstreamServices>,
  handle: EgressWebSocketHandle,
  reader: ReadableStreamDefaultReader<WebSocketClientMessage>,
  firstRawText: string,
  firstIsTerminal: boolean,
  isTerminalEvent: (type: string) => boolean,
  controlEventHandler: WebSocketControlEventHandler | null,
  recorder: HttpCaptureRecorder | undefined,
): Stream<Uint8Array, HttpTransportFailure> => {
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

  return createStream<Result<Uint8Array, HttpTransportFailure>>(scope, producer => (async function* () {
    let recorderTerminated = false;
    const terminateRecorderCancel = (reason?: unknown): void => {
      if (recorderTerminated) return;
      recorderTerminated = true;
      recorder?.cancel(reason);
    };

    let reachedTerminal = false;
    let discardedByAbort = false;

    const onAbort = (): void => {
      discardedByAbort = true;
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
      const firstChunk = encodeSseDataChunk(firstRawText);
      recorder?.recordChunk(firstChunk);
      yield ok(firstChunk);

      if (firstIsTerminal) {
        reachedTerminal = true;
        recorderTerminated = true;
        recorder?.finish();
        return;
      }

      while (true) {
        let step: ReadableStreamReadResult<WebSocketClientMessage>;
        try {
          step = await reader.read();
        } catch (error) {
          if (discardedByAbort || producer.signal.aborted) {
            discardedByAbort = true;
            terminateRecorderCancel(producer.signal.reason);
            yield err(abortedHttpTransportFailure(producer.signal, error));
            return;
          }
          recorderTerminated = true;
          recorder?.fail(error);
          yield err({
            kind: 'transport',
            error: error instanceof Error ? error : new HttpTransportError(error),
          });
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
          yield err({ kind: 'transport', error: eofErr });
          return;
        }

        const message = step.value;
        if (message.kind !== 'text') {
          const binaryErr = new UpstreamContractError(
            'Upstream WebSocket emitted unexpected binary frame',
            { status: 200, contentType: 'text/event-stream', bodySnippet: '<binary>', headers: [] },
          );
          recorderTerminated = true;
          recorder?.fail(binaryErr);
          yield err({ kind: 'transport', error: binaryErr });
          return;
        }

        const parsed = tryParseJsonObject(message.text);
        const eventType = typeof parsed?.type === 'string' ? parsed.type : null;
        if (eventType === 'ping') continue;
        if (parsed !== null && controlEventHandler?.(parsed, message.text) === true) continue;

        const chunk = encodeSseDataChunk(message.text);
        recorder?.recordChunk(chunk);
        yield ok(chunk);

        if (eventType !== null && isTerminalEvent(eventType)) {
          reachedTerminal = true;
          recorderTerminated = true;
          recorder?.finish();
          return;
        }
      }
    } finally {
      producer.signal.removeEventListener('abort', onAbort);
      if (!recorderTerminated) {
        terminateRecorderCancel(discardedByAbort ? producer.signal.reason : undefined);
      }
      releaseReader();
      if (!reachedTerminal) {
        await handle.discard(discardedByAbort ? producer.signal.reason : 'stream terminated before terminal event').catch(() => {});
      }
    }
  })(), {
    onDisposeUnopened: () => {
      const reason = scope.signal.aborted ? scope.signal.reason : 'unopened websocket response disposed';
      recorder?.cancel(reason);
      releaseReader();
      return handle.discard(reason).catch(() => {});
    },
  });
};

const readFirstMessageWithAbort = async (
  reader: ReadableStreamDefaultReader<WebSocketClientMessage>,
  handle: EgressWebSocketHandle,
  signal: AbortSignal,
): Promise<ReadableStreamReadResult<WebSocketClientMessage>> => {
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

// Outbound WebSocket transport terminal symmetric to `sendHttpStage`.
// Emits `'outbound.http.raw'` (synthesized `200 text/event-stream` for live
// turns or non-2xx JSON for pre-stream protocol/upgrade errors) and
// `'outbound.http.dialStartedAt'` so `readHttpResponseStage`, protocol
// decoders, auth retries, quota capture, and metering compose identically
// across HTTP and WebSocket egress.
export const createSendWebSocketStage = <
  const ExtraNeeds extends TypedKeySpec = Record<never, never>,
>(
  options: SendWebSocketStageOptions<ExtraNeeds>,
) => {
  const stageName = options.name ?? 'upstream:send-websocket';
  const extraNeedKeys = options.needs === undefined ? [] : Object.keys(options.needs);
  const isTerminalEvent = options.isTerminalEvent ?? defaultIsTerminalEvent;

  const baseNeeds = {
    'outbound.http.url': required<string>(),
    'outbound.http.method': required<string>(),
    'outbound.http.headers': required<HttpHeaders>(),
    'outbound.http.body': required<HttpRequestBody>(),
    upstream: required<UpstreamSnapshot>(),
  };
  const needs = (options.needs === undefined
    ? baseNeeds
    : { ...baseNeeds, ...options.needs }) as typeof baseNeeds & ExtraNeeds;

  return defineTerminal({
    name: stageName,
    services: service<UpstreamServices>(),
    request: needs,
    response: {
      'outbound.http.raw': required<Result<OutboundHttpRawResponse, HttpTransportFailure>>(),
      'outbound.http.dialStartedAt': optional<number>(),
    },
    execute: async (req, scope) => {
      if (scope.signal.aborted) {
        return { 'outbound.http.raw': err(abortedHttpTransportFailure(scope.signal)) };
      }

      const egressWs = scope.services.egressWebSocket;
      if (egressWs === undefined) {
        throw new Error(`Stage "${stageName}" requires UpstreamServices.egressWebSocket`);
      }

      const reqRecord = req as Record<string, unknown>;
      const upstream = reqRecord.upstream as UpstreamSnapshot;
      const url = reqRecord['outbound.http.url'] as string;
      const method = reqRecord['outbound.http.method'] as string;
      const headers = reqRecord['outbound.http.headers'] as HttpHeaders;
      const body = reqRecord['outbound.http.body'] as HttpRequestBody;

      const stageInputRecord: Record<string, unknown> = {
        upstream,
        url,
        method,
        headers,
      };
      for (const key of extraNeedKeys) {
        if (Object.hasOwn(reqRecord, key)) {
          stageInputRecord[key] = reqRecord[key];
        }
      }
      const stageInput = stageInputRecord as SendWebSocketInput<ExtraNeeds>;
      const connectionKey = options.resolveConnectionKey(stageInput);
      const controlEventHandler = options.createControlEventHandler?.(stageInput, scope) ?? null;

      const serialized = serializeHttpRequestBody(body, headers, scope.services.fileStore);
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
          method,
          headers,
          body: captureBody,
        });
        bodyTee?.onCaptureAttached();
      }

      const dialStartedAt = performance.now();
      let handle: EgressWebSocketHandle;
      try {
        handle = await egressWs.acquire({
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
            'outbound.http.raw': err(abortedHttpTransportFailure(scope.signal, error)),
            'outbound.http.dialStartedAt': dialStartedAt,
          };
        }
        if (error instanceof WebSocketUpgradeRejectedError) {
          bodyTee?.detachUnpulledWire();
          const rejectHeaders: HttpHeaders = error.headers;
          const rejectHead: HttpResponseHead = { status: error.status, headers: rejectHeaders };
          recorder?.recordResponse(rejectHead);
          if (error.body.byteLength > 0) recorder?.recordChunk(error.body);
          recorder?.finish();

          // Surface 401 and 429 as HTTP responses so upstream auth refresh,
          // quota capture, and failover see the exact upstream status/headers.
          if (error.status === 401 || error.status === 429) {
            const rawBody = error.body.byteLength > 0 ? singleBytesStream(scope, error.body) : null;
            return {
              'outbound.http.raw': rawBody === null
                ? ok({ head: rejectHead, body: null })
                : carryResources(ok({ head: rejectHead, body: rawBody }), rawBody),
              'outbound.http.dialStartedAt': dialStartedAt,
            };
          }

          return {
            'outbound.http.raw': err({
              kind: 'transport',
              error: new WebSocketHandshakeRejectedError({
                status: error.status,
                statusText: error.statusText,
                headers: rejectHeaders,
                body: error.body,
                cause: error,
              }),
            }),
            'outbound.http.dialStartedAt': dialStartedAt,
          };
        }

        bodyTee?.detachWire();
        recorder?.fail(error);
        if (isFailoverTransportError(error)) {
          return {
            'outbound.http.raw': err({ kind: 'transport', error }),
            'outbound.http.dialStartedAt': dialStartedAt,
          };
        }
        throw error;
      }

      // Check server-advertised message size cap before transmitting any bytes
      // so oversized payloads fall back to HTTP without tearing down the live WS.
      const maxMessageBytes = options.resolveMaxMessageBytes?.(handle.connection.responseHeaders) ?? null;
      if (maxMessageBytes !== null && bodyByteLength > maxMessageBytes) {
        bodyTee?.detachUnpulledWire();
        const errorJson = JSON.stringify({
          type: 'error',
          status: 400,
          error: {
            type: 'invalid_request_error',
            code: 'websocket_message_too_large',
            message: `WebSocket request payload (${bodyByteLength} bytes) exceeds server limit (${maxMessageBytes} bytes).`,
          },
        });
        const errorBytes = utf8Encoder.encode(errorJson);
        const errorHead: HttpResponseHead = {
          status: 400,
          headers: [['content-type', 'application/json']],
        };
        recorder?.recordResponse(errorHead);
        recorder?.recordChunk(errorBytes);
        recorder?.finish();
        const rawBody = singleBytesStream(scope, errorBytes);
        return {
          'outbound.http.raw': carryResources(ok({ head: errorHead, body: rawBody }), rawBody),
          'outbound.http.dialStartedAt': dialStartedAt,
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
            'outbound.http.raw': err(abortedHttpTransportFailure(scope.signal, error)),
            'outbound.http.dialStartedAt': dialStartedAt,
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
          'outbound.http.raw': err({ kind: 'transport', error: transportErr }),
          'outbound.http.dialStartedAt': dialStartedAt,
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
          let step: ReadableStreamReadResult<WebSocketClientMessage>;
          try {
            step = await readFirstMessageWithAbort(reader, handle, scope.signal);
          } catch (error) {
            releaseReader();
            await handle.discard(error).catch(() => {});
            if (scope.signal.aborted) {
              recorder?.cancel(scope.signal.reason);
              return {
                'outbound.http.raw': err(abortedHttpTransportFailure(scope.signal, error)),
                'outbound.http.dialStartedAt': dialStartedAt,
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
              'outbound.http.raw': err({ kind: 'transport', error: transportErr }),
              'outbound.http.dialStartedAt': dialStartedAt,
            };
          }

          if (step.done) {
            releaseReader();
            await handle.discard('upstream websocket closed before first response event').catch(() => {});
            if (scope.signal.aborted) {
              recorder?.cancel(scope.signal.reason);
              return {
                'outbound.http.raw': err(abortedHttpTransportFailure(scope.signal)),
                'outbound.http.dialStartedAt': dialStartedAt,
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
              'outbound.http.raw': err({ kind: 'transport', error: eofErr }),
              'outbound.http.dialStartedAt': dialStartedAt,
            };
          }

          const message = step.value;
          if (message.kind !== 'text') {
            releaseReader();
            const binaryErr = new UpstreamContractError(
              'Upstream WebSocket emitted unexpected binary frame before first response event',
              { status: 200, contentType: 'text/event-stream', bodySnippet: '<binary>', headers: [] },
            );
            recorder?.fail(binaryErr);
            await handle.discard(binaryErr).catch(() => {});
            return {
              'outbound.http.raw': err({ kind: 'transport', error: binaryErr }),
              'outbound.http.dialStartedAt': dialStartedAt,
            };
          }

          const parsed = tryParseJsonObject(message.text);
          const eventType = typeof parsed?.type === 'string' ? parsed.type : null;
          if (eventType === 'ping') continue;

          if (eventType === 'error' && parsed !== null) {
            // Pre-stream wrapped WebSocket error frame: release reader without
            // closing the socket so the session branch decides whether to reuse
            // (e.g. previous_response_not_found) or discard (e.g. connection limit / 5xx).
            releaseReader();
            const errorFrame = parsePreStreamErrorFrame(parsed, message.text);
            recorder?.recordResponse(errorFrame.head);
            if (errorFrame.bytes.byteLength > 0) recorder?.recordChunk(errorFrame.bytes);
            recorder?.finish();
            const rawBody = singleBytesStream(scope, errorFrame.bytes);
            return {
              'outbound.http.raw': carryResources(ok({ head: errorFrame.head, body: rawBody }), rawBody),
              'outbound.http.dialStartedAt': dialStartedAt,
            };
          }

          if (parsed !== null && controlEventHandler?.(parsed, message.text) === true) {
            continue;
          }

          // First protocol stream event arrived: commit turn ownership of the
          // socket and transfer `reader` custody into the SSE stream.
          handle.markTurnActive();
          const head: HttpResponseHead = {
            status: 200,
            headers: handle.reused
              ? [['content-type', 'text/event-stream']]
              : handshakeHeadersForFirstTurn(handle.connection.responseHeaders),
          };
          recorder?.recordResponse(head);
          const firstIsTerminal = eventType !== null && isTerminalEvent(eventType);
          released = true; // Ownership transferred to stream wrapper.
          const sseBody = createWebSocketSseBodyStream(
            scope,
            handle,
            reader,
            message.text,
            firstIsTerminal,
            isTerminalEvent,
            controlEventHandler,
            recorder,
          );
          return {
            'outbound.http.raw': carryResources(ok({ head, body: sseBody }), sseBody),
            'outbound.http.dialStartedAt': dialStartedAt,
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
