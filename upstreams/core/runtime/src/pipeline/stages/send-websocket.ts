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
import type { UpstreamServices } from '../space.ts';
import type { OutboundWebSocketResponse } from '../websocket.ts';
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
  getHeader,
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
import type { BufferedHttpBody, HttpRequestBody } from '@floway-dev/protocols/common';
import type { UpstreamSnapshot } from '@floway-dev/upstream-shared';

const utf8Encoder = new TextEncoder();

// RFC 6455 / HTTP hop-by-hop response headers from the 101 upgrade handshake
// that must not leak onto the turn response head.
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
  readonly headers: HttpHeaders;
  readonly connectionKey: string;
} & PickTypedSpec<ExtraNeeds>;

export interface SendWebSocketStageOptions<
  ExtraNeeds extends TypedKeySpec = Record<never, never>,
> {
  readonly name?: string;
  readonly needs?: ExtraNeeds;
  readonly resolveMaxMessageBytes?: (responseHeaders: HttpHeaderLines) => number | null;
  /**
   * Eagerly construct a per-turn control-event handler (capture only scalars
   * and service handles — never request payloads). Returning `true` consumes a
   * vendor-specific non-protocol frame (e.g. `codex.rate_limits`) without
   * emitting it into `outbound.ws.response`.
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
): {
  readonly head: HttpResponseHead;
  readonly body: BufferedHttpBody;
  readonly captureText: string;
} => {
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

  let normalizedObject: Record<string, unknown> = parsed;
  let captureText = rawText;
  if (nestedError !== null && typeof nestedError.message !== 'string') {
    normalizedObject = {
      ...parsed,
      error: { ...nestedError, message: code ?? 'WebSocket request failed' },
    };
    captureText = JSON.stringify(normalizedObject);
  } else if (nestedError === null && typeof parsed.message !== 'string') {
    normalizedObject = {
      ...parsed,
      message: code ?? 'WebSocket request failed',
    };
    captureText = JSON.stringify(normalizedObject);
  }

  return {
    head: { status, headers },
    body: { kind: 'json', value: normalizedObject },
    captureText,
  };
};

const handshakeHeadersForFirstTurn = (responseHeaders: HttpHeaderLines): HttpHeaders => {
  const entries: HttpHeaderEntry[] = [];
  for (const [name, value] of responseHeaders) {
    if (UPGRADE_HANDSHAKE_STRIPPED_RESPONSE_HEADERS.has(name.toLowerCase())) continue;
    entries.push([name, value]);
  }
  return entries;
};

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
const createWebSocketMessageStream = (
  scope: StageScope<UpstreamServices>,
  handle: OutboundWebSocketHandle,
  reader: ReadableStreamDefaultReader<WebSocketClientMessage>,
  firstRawText: string,
  firstIsTerminal: boolean,
  isTerminalEvent: (type: string) => boolean,
  controlEventHandler: WebSocketControlEventHandler | null,
  recorder: HttpCaptureRecorder | undefined,
): Stream<string, HttpTransportFailure> => {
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

  return createStream<Result<string, HttpTransportFailure>>(scope, producer => (async function* () {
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
      if (recorder !== undefined) {
        recorder.recordChunk(utf8Encoder.encode(`${firstRawText}\n`));
      }
      yield ok(firstRawText);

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
            { status: 200, contentType: 'application/json', bodySnippet: '<binary>', headers: [] },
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

        if (recorder !== undefined) {
          recorder.recordChunk(utf8Encoder.encode(`${message.text}\n`));
        }
        yield ok(message.text);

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
  handle: OutboundWebSocketHandle,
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
// Consumes `outbound.http.{url,headers}` (upgrade handshake) together with
// `outbound.ws.{connectionKey,message}` and emits structured
// `outbound.ws.response` + `outbound.dialStartedAt` with no SSE framing
// round-trip.
export const createSendWebSocketStage = <
  const ExtraNeeds extends TypedKeySpec = Record<never, never>,
>(
  options: SendWebSocketStageOptions<ExtraNeeds> = {},
) => {
  const stageName = options.name ?? 'upstream:send-websocket';
  const extraNeedKeys = options.needs === undefined ? [] : Object.keys(options.needs);
  const isTerminalEvent = options.isTerminalEvent ?? defaultIsTerminalEvent;

  const baseNeeds = {
    'outbound.http.url': required<string>(),
    'outbound.http.headers': required<HttpHeaders>(),
    'outbound.ws.connectionKey': required<string>(),
    'outbound.ws.message': required<HttpRequestBody>(),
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
      'outbound.ws.response': required<Result<OutboundWebSocketResponse, HttpTransportFailure>>(),
      'outbound.dialStartedAt': optional<number>(),
    },
    execute: async (req, scope) => {
      if (scope.signal.aborted) {
        return { 'outbound.ws.response': err(abortedHttpTransportFailure(scope.signal)) };
      }

      const wsService = scope.services.ws;
      if (wsService === undefined) {
        throw new Error(`Stage "${stageName}" requires UpstreamServices.ws`);
      }

      const reqRecord = req as Record<string, unknown>;
      const upstream = reqRecord.upstream as UpstreamSnapshot;
      const url = reqRecord['outbound.http.url'] as string;
      const headers = reqRecord['outbound.http.headers'] as HttpHeaders;
      const connectionKey = reqRecord['outbound.ws.connectionKey'] as string;
      const messageBody = reqRecord['outbound.ws.message'] as HttpRequestBody;

      const stageInputRecord: Record<string, unknown> = {
        upstream,
        url,
        headers,
        connectionKey,
      };
      for (const key of extraNeedKeys) {
        if (Object.hasOwn(reqRecord, key)) {
          stageInputRecord[key] = reqRecord[key];
        }
      }
      const stageInput = stageInputRecord as SendWebSocketInput<ExtraNeeds>;
      const controlEventHandler = options.createControlEventHandler?.(stageInput, scope) ?? null;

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
            'outbound.ws.response': err(abortedHttpTransportFailure(scope.signal, error)),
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

          // Surface 401 and 429 as error-body responses so upstream auth
          // refresh, quota capture, and failover see the exact upstream
          // status and headers.
          if (error.status === 401 || error.status === 429) {
            const contentType = getHeader(rejectHead.headers, 'content-type') ?? null;
            return {
              'outbound.ws.response': ok({
                kind: 'error-body',
                head: rejectHead,
                body: parseBufferedHttpBody(error.body, contentType),
              }),
              'outbound.dialStartedAt': dialStartedAt,
            };
          }

          return {
            'outbound.ws.response': err({
              kind: 'transport',
              error: new WebSocketHandshakeRejectedError({
                status: error.status,
                statusText: error.statusText,
                headers: rejectHeaders,
                body: error.body,
                cause: error,
              }),
            }),
            'outbound.dialStartedAt': dialStartedAt,
          };
        }

        bodyTee?.detachWire();
        recorder?.fail(error);
        if (isFailoverTransportError(error)) {
          return {
            'outbound.ws.response': err({ kind: 'transport', error }),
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
          'outbound.ws.response': ok({
            kind: 'error-body',
            head: errorHead,
            body: { kind: 'json', value: errorPayload },
          }),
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
            'outbound.ws.response': err(abortedHttpTransportFailure(scope.signal, error)),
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
          'outbound.ws.response': err({ kind: 'transport', error: transportErr }),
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
          let step: ReadableStreamReadResult<WebSocketClientMessage>;
          try {
            step = await readFirstMessageWithAbort(reader, handle, scope.signal);
          } catch (error) {
            releaseReader();
            await handle.discard(error).catch(() => {});
            if (scope.signal.aborted) {
              recorder?.cancel(scope.signal.reason);
              return {
                'outbound.ws.response': err(abortedHttpTransportFailure(scope.signal, error)),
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
              'outbound.ws.response': err({ kind: 'transport', error: transportErr }),
              'outbound.dialStartedAt': dialStartedAt,
            };
          }

          if (step.done) {
            releaseReader();
            await handle.discard('upstream websocket closed before first response event').catch(() => {});
            if (scope.signal.aborted) {
              recorder?.cancel(scope.signal.reason);
              return {
                'outbound.ws.response': err(abortedHttpTransportFailure(scope.signal)),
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
              'outbound.ws.response': err({ kind: 'transport', error: eofErr }),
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
              'outbound.ws.response': err({ kind: 'transport', error: binaryErr }),
              'outbound.dialStartedAt': dialStartedAt,
            };
          }

          const parsed = tryParseJsonObject(message.text);
          const eventType = typeof parsed?.type === 'string' ? parsed.type : null;
          if (eventType === 'ping') continue;

          if (eventType === 'error' && parsed !== null) {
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
              'outbound.ws.response': ok({
                kind: 'error-body',
                head: errorFrame.head,
                body: errorFrame.body,
              }),
              'outbound.dialStartedAt': dialStartedAt,
            };
          }

          if (parsed !== null && controlEventHandler?.(parsed, message.text) === true) {
            continue;
          }

          // First protocol stream event arrived: commit turn ownership of the
          // socket and transfer `reader` custody into the message stream.
          handle.markTurnActive();
          const head: HttpResponseHead = {
            status: 200,
            headers: handle.reused
              ? []
              : handshakeHeadersForFirstTurn(handle.connection.responseHeaders),
          };
          recorder?.recordResponse(head);
          const firstIsTerminal = eventType !== null && isTerminalEvent(eventType);
          released = true; // Ownership transferred to stream wrapper.
          const messages = createWebSocketMessageStream(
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
            'outbound.ws.response': carryResources(ok({ kind: 'ok', head, messages }), messages),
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

export const sendWebSocketStage = createSendWebSocketStage();
