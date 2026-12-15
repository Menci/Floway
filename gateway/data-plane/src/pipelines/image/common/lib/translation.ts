import {
  bufferedBodyText,
  operationStreamErrorToError,
  serializeBufferedHttpResponseBody,
  type GatewayServices,
  type UpstreamTranslationMeta,
} from '../../../common/index.ts';
import type { DumpTargetApi } from '@floway-dev/gateway-contracts';
import {
  createStream,
  deleteHeader,
  err,
  headersToPlainEntries,
  isStream,
  ok,
  type Err,
  type HttpHeaders,
  type Result,
  type StageScope,
  type Stream,
} from '@floway-dev/pipeline';
import {
  encodeJsonBody,
  eventFrame,
  isJsonObject,
} from '@floway-dev/protocols/common';
import type {
  CanonicalImageResponse,
  ImageTranslationResult,
} from '@floway-dev/translate/images';
import {
  operationOk,
  type OperationError,
  type OperationOk,
  type OperationStreamError,
} from '@floway-dev/upstream';

export const stripBodyHeaders = (headers: HttpHeaders): HttpHeaders =>
  deleteHeader(deleteHeader(headers, 'content-type'), 'content-length');

const extractJsonErrorMessage = (value: unknown): string | null => {
  if (!isJsonObject(value)) return null;
  if (isJsonObject(value.error) && typeof value.error.message === 'string' && value.error.message.length > 0) {
    return value.error.message;
  }
  if (typeof value.message === 'string' && value.message.length > 0) {
    return value.message;
  }
  return null;
};

// Shared upstream error translation for cross-protocol image branches: preserves
// transport/aborted failures, captures the verbatim pre-translation error
// envelope onto `upstreamTranslation`, strips body framing headers, and
// delegates source-protocol envelope construction to `renderError`.
export const translateImageUpstreamError = <TSourceError>(
  targetApi: DumpTargetApi,
  error: OperationError<unknown>,
  renderError: (status: number, message: string, headers: HttpHeaders) => Err<OperationError<TSourceError>>,
): {
  readonly response: Err<OperationError<TSourceError>>;
  readonly upstreamTranslation: UpstreamTranslationMeta;
} => {
  if (error.kind === 'transport' || error.kind === 'aborted') {
    return {
      response: err(error),
      upstreamTranslation: { targetApi },
    };
  }

  const { status, headers } = error.head;
  const cleanHeaders = stripBodyHeaders(headers);
  const upstreamTranslation: UpstreamTranslationMeta = {
    targetApi,
    errorEnvelope: {
      status,
      headers: headersToPlainEntries(headers),
      body: error.kind === 'protocol'
        ? encodeJsonBody(error.error)
        : serializeBufferedHttpResponseBody(error.body),
    },
  };

  let message = '';
  if (error.kind === 'protocol') {
    message = extractJsonErrorMessage(error.error) ?? '';
  } else if (error.body.kind === 'json') {
    message = extractJsonErrorMessage(error.body.value) ?? bufferedBodyText(error.body).trim();
  } else {
    message = bufferedBodyText(error.body).trim();
  }
  if (message.length === 0) {
    message = `Image upstream returned HTTP ${status}.`;
  }

  return {
    response: renderError(status, message, cleanHeaders),
    upstreamTranslation,
  };
};

export interface ImageStreamInBandError {
  readonly status: number;
  readonly message: string;
  readonly rawPayload: unknown;
}

export type ImageStreamCollectorOutcome =
  | { readonly kind: 'ok'; readonly response: CanonicalImageResponse }
  | { readonly kind: 'in-band-error'; readonly error: ImageStreamInBandError }
  | { readonly kind: 'empty'; readonly message: string };

export interface ImageStreamCollector<TTargetEvent> {
  readonly accept: (event: TTargetEvent) => void;
  readonly finish: () => ImageStreamCollectorOutcome;
}

// Adapts a streaming image target (such as a multimodal chat target) to a
// source protocol that serves either a scalar JSON response (`stream: false`)
// or an SSE stream (`stream: true`). Records `dump.upstreamFrame` for every
// target event and stamps `upstreamTranslation` for `applyTranslationDumpStage`.
export const adaptStreamingImageTargetResponse = async <
  TSourceScalar,
  TSourceEvent,
  TSourceError,
  TTargetEvent,
>(
  scope: StageScope<GatewayServices>,
  options: {
    readonly targetApi: DumpTargetApi;
    readonly stream: boolean;
    readonly targetResponse: Result<
      OperationOk<Stream<TTargetEvent, OperationStreamError>>,
      OperationError<unknown>
    >;
    readonly createCollector: () => ImageStreamCollector<TTargetEvent>;
    readonly encodeScalar: (canonical: CanonicalImageResponse) => ImageTranslationResult<TSourceScalar>;
    readonly encodeStreamItem: (canonical: CanonicalImageResponse) => ImageTranslationResult<TSourceEvent>;
    readonly renderProtocolError: (
      status: number,
      message: string,
      headers?: HttpHeaders,
    ) => Err<OperationError<TSourceError>>;
    readonly renderStreamError: (status: number, message: string) => TSourceEvent;
  },
): Promise<{
  readonly response: Result<
    OperationOk<TSourceScalar | Stream<TSourceEvent, OperationStreamError>>,
    OperationError<TSourceError>
  >;
  readonly upstreamTranslation: UpstreamTranslationMeta;
}> => {
  const {
    targetApi,
    stream,
    targetResponse,
    createCollector,
    encodeScalar,
    encodeStreamItem,
    renderProtocolError,
    renderStreamError,
  } = options;

  if (!targetResponse.ok) {
    return translateImageUpstreamError(targetApi, targetResponse.error, renderProtocolError);
  }

  const { head, body: targetStream } = targetResponse.value;
  const baseTranslation: UpstreamTranslationMeta = { targetApi };

  if (!stream) {
    const reader = scope.open(targetStream);
    const collector = createCollector();
    try {
      for await (const item of reader) {
        if (!item.ok) {
          if (item.error.kind === 'aborted') {
            return {
              response: err({
                kind: 'aborted',
                ...(item.error.reason === undefined ? {} : { reason: item.error.reason }),
              }),
              upstreamTranslation: baseTranslation,
            };
          }
          const cause = operationStreamErrorToError(item.error);
          return {
            response: renderProtocolError(502, cause.message),
            upstreamTranslation: baseTranslation,
          };
        }
        scope.services.dump?.upstreamFrame(eventFrame(item.value));
        collector.accept(item.value);
      }
    } finally {
      reader.discard();
    }

    const cleanHeaders = stripBodyHeaders(head.headers);
    const outcome = collector.finish();
    if (outcome.kind === 'in-band-error') {
      return {
        response: renderProtocolError(outcome.error.status, outcome.error.message, cleanHeaders),
        upstreamTranslation: {
          targetApi,
          errorEnvelope: {
            status: outcome.error.status,
            headers: headersToPlainEntries(head.headers),
            body: encodeJsonBody(outcome.error.rawPayload),
          },
        },
      };
    }
    if (outcome.kind === 'empty') {
      return {
        response: renderProtocolError(502, outcome.message, cleanHeaders),
        upstreamTranslation: baseTranslation,
      };
    }
    const encoded = encodeScalar(outcome.response);
    if (!encoded.ok) {
      return {
        response: renderProtocolError(502, encoded.message, cleanHeaders),
        upstreamTranslation: baseTranslation,
      };
    }
    return {
      response: operationOk({ status: head.status, headers: cleanHeaders }, encoded.value),
      upstreamTranslation: baseTranslation,
    };
  }

  const translatedStream: Stream<TSourceEvent, OperationStreamError> = createStream(
    scope,
    producer => (async function* (): AsyncGenerator<Result<TSourceEvent, OperationStreamError>> {
      const reader = producer.open(targetStream);
      const collector = createCollector();
      try {
        for await (const item of reader) {
          if (!item.ok) {
            yield item;
            return;
          }
          producer.services.dump?.upstreamFrame(eventFrame(item.value));
          collector.accept(item.value);
        }
      } finally {
        reader.discard();
      }

      if (producer.signal.aborted) return;
      const outcome = collector.finish();
      if (outcome.kind === 'in-band-error') {
        yield ok(renderStreamError(outcome.error.status, outcome.error.message));
        return;
      }
      if (outcome.kind === 'empty') {
        yield ok(renderStreamError(502, outcome.message));
        return;
      }
      const encoded = encodeStreamItem(outcome.response);
      if (!encoded.ok) {
        yield ok(renderStreamError(502, encoded.message));
        return;
      }
      yield ok(encoded.value);
    })(),
    { moveResources: [targetStream] },
  );

  return {
    response: operationOk(head, translatedStream),
    upstreamTranslation: baseTranslation,
  };
};

// Adapts an image target whose response body may be scalar or streaming into a
// streaming source protocol (such as Gemini GenerateContent or any future
// streaming multimodal chat protocol).
export const adaptImageTargetToProtocolStream = <
  TTargetScalar,
  TTargetEvent,
  TSourceEvent,
>(
  scope: StageScope<GatewayServices>,
  options: {
    readonly body: TTargetScalar | Stream<TTargetEvent, OperationStreamError>;
    readonly decodeScalar: (scalar: TTargetScalar) => ImageTranslationResult<CanonicalImageResponse>;
    readonly createCollector: () => ImageStreamCollector<TTargetEvent>;
    readonly dumpFrameEvent?: (event: TTargetEvent) => unknown;
    readonly encodeSourceEvent: (canonical: CanonicalImageResponse) => ImageTranslationResult<TSourceEvent>;
    readonly renderStreamError: (status: number, message: string) => TSourceEvent;
  },
): Stream<TSourceEvent, OperationStreamError> => {
  const {
    body,
    decodeScalar,
    createCollector,
    dumpFrameEvent,
    encodeSourceEvent,
    renderStreamError,
  } = options;

  if (!isStream(body)) {
    const decoded = decodeScalar(body);
    const event = decoded.ok
      ? (() => {
          const encoded = encodeSourceEvent(decoded.value);
          return encoded.ok ? encoded.value : renderStreamError(502, encoded.message);
        })()
      : renderStreamError(502, decoded.message);
    return createStream(scope, () => (async function* (): AsyncGenerator<Result<TSourceEvent, OperationStreamError>> {
      yield ok(event);
    })());
  }

  return createStream(
    scope,
    producer => (async function* (): AsyncGenerator<Result<TSourceEvent, OperationStreamError>> {
      const reader = producer.open(body);
      const collector = createCollector();
      try {
        for await (const item of reader) {
          if (!item.ok) {
            yield item;
            return;
          }
          const framePayload = dumpFrameEvent !== undefined ? dumpFrameEvent(item.value) : item.value;
          producer.services.dump?.upstreamFrame(eventFrame(framePayload));
          collector.accept(item.value);
        }
      } finally {
        reader.discard();
      }

      if (producer.signal.aborted) return;
      const outcome = collector.finish();
      if (outcome.kind === 'in-band-error') {
        yield ok(renderStreamError(outcome.error.status, outcome.error.message));
        return;
      }
      if (outcome.kind === 'empty') {
        yield ok(renderStreamError(502, outcome.message));
        return;
      }
      const encoded = encodeSourceEvent(outcome.response);
      if (!encoded.ok) {
        yield ok(renderStreamError(502, encoded.message));
        return;
      }
      yield ok(encoded.value);
    })(),
    { moveResources: [body] },
  );
};
