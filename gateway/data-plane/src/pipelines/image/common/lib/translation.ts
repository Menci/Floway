import {
  abortedOperationStreamReason,
  isAbortedOperationStreamError,
  operationStreamErrorToError,
  translateUpstreamError,
  type GatewayServices,
  type UpstreamTranslationMeta,
} from '../../../common/index.ts';
import type { DumpTargetApi } from '@floway-dev/gateway-contracts';
import {
  createStream,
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

interface ImageStreamInBandError {
  readonly status: number;
  readonly message: string;
  readonly rawPayload?: unknown;
}

export type ImageStreamCollectorOutcome =
  | { readonly kind: 'ok'; readonly response: CanonicalImageResponse }
  | { readonly kind: 'in-band-error'; readonly error: ImageStreamInBandError }
  | { readonly kind: 'empty'; readonly message: string };

export interface ImageStreamCollector<TTargetEvent> {
  readonly accept: (event: TTargetEvent) => void;
  readonly finish: () => ImageStreamCollectorOutcome;
}

const collectImageTargetStreamToEvent = <TTargetEvent, TSourceItem, TSourceStreamError>(
  scope: StageScope<GatewayServices>,
  targetStream: Stream<TTargetEvent, OperationStreamError>,
  options: {
    readonly createCollector: () => ImageStreamCollector<TTargetEvent>;
    readonly dumpFrameEvent?: (event: TTargetEvent) => unknown;
    readonly encodeStreamItem: (canonical: CanonicalImageResponse) => TSourceItem;
    readonly renderStreamError: (status: number, message: string) => TSourceStreamError;
  },
): Stream<TSourceItem | TSourceStreamError, OperationStreamError> =>
  createStream(
    scope,
    producer => (async function* (): AsyncGenerator<Result<TSourceItem | TSourceStreamError, OperationStreamError>> {
      const reader = producer.open(targetStream);
      const collector = options.createCollector();
      try {
        for await (const item of reader) {
          if (!item.ok) {
            yield item;
            return;
          }
          const framePayload = options.dumpFrameEvent !== undefined ? options.dumpFrameEvent(item.value) : item.value;
          producer.services.dump?.upstreamFrame(eventFrame(framePayload));
          collector.accept(item.value);
        }
      } finally {
        reader.discard();
      }

      if (producer.signal.aborted) return;
      const outcome = collector.finish();
      if (outcome.kind === 'in-band-error') {
        yield ok(options.renderStreamError(outcome.error.status, outcome.error.message));
        return;
      }
      if (outcome.kind === 'empty') {
        yield ok(options.renderStreamError(502, outcome.message));
        return;
      }
      yield ok(options.encodeStreamItem(outcome.response));
    })(),
    { moveResources: [targetStream] },
  );

// Adapts a streaming image target (such as a multimodal chat target) to a
// scalar JSON response. Drains the target stream, captures pre-translation
// upstream frames and error envelopes, and translates errors via the shared IR
// error path.
export const adaptImageStreamTargetToScalar = async <
  TSourceScalar,
  TSourceError,
  TTargetEvent,
>(
  scope: StageScope<GatewayServices>,
  options: {
    readonly targetApi: DumpTargetApi;
    readonly targetResponse: Result<
      OperationOk<Stream<TTargetEvent, OperationStreamError>>,
      OperationError<unknown>
    >;
    readonly createCollector: () => ImageStreamCollector<TTargetEvent>;
    readonly encodeScalar: (canonical: CanonicalImageResponse) => TSourceScalar;
    readonly translateError: (status: number, body: unknown) => { readonly status: number; readonly body: TSourceError } | undefined;
    readonly renderProtocolError: (
      status: number,
      message: string,
      headers?: HttpHeaders,
    ) => Err<OperationError<TSourceError>>;
  },
): Promise<{
  readonly response: Result<OperationOk<TSourceScalar>, OperationError<TSourceError>>;
  readonly upstreamTranslation: UpstreamTranslationMeta;
}> => {
  const {
    targetApi,
    targetResponse,
    createCollector,
    encodeScalar,
    translateError,
    renderProtocolError,
  } = options;

  if (!targetResponse.ok) {
    return translateUpstreamError<TSourceError>(targetResponse.error, { targetApi, translateError });
  }

  const { head, body: targetStream } = targetResponse.value;
  const baseTranslation: UpstreamTranslationMeta = { targetApi };
  const reader = scope.open(targetStream);
  const collector = createCollector();
  try {
    for await (const item of reader) {
      if (!item.ok) {
        if (isAbortedOperationStreamError(item.error)) {
          const reason = abortedOperationStreamReason(item.error);
          return {
            response: err({
              kind: 'aborted',
              ...(reason === undefined ? {} : { reason }),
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

  const outcome = collector.finish();
  if (outcome.kind === 'in-band-error') {
    return {
      response: renderProtocolError(outcome.error.status, outcome.error.message, head.headers),
      upstreamTranslation: {
        targetApi,
        ...(outcome.error.rawPayload !== undefined
          ? {
              errorEnvelope: {
                status: outcome.error.status,
                headers: headersToPlainEntries(head.headers),
                body: encodeJsonBody(outcome.error.rawPayload),
              },
            }
          : {}),
      },
    };
  }
  if (outcome.kind === 'empty') {
    return {
      response: renderProtocolError(502, outcome.message, head.headers),
      upstreamTranslation: baseTranslation,
    };
  }
  return {
    response: operationOk(head, encodeScalar(outcome.response)),
    upstreamTranslation: baseTranslation,
  };
};

// Adapts a scalar-or-streaming image target response to a streaming source
// protocol (OpenAI Images SSE, Gemini GenerateContent, or any future streaming
// multimodal chat protocol).
export const adaptImageTargetToStream = <
  TTargetScalar,
  TTargetEvent,
  TSourceItem,
  TSourceStreamError,
  TSourceError,
>(
  scope: StageScope<GatewayServices>,
  options: {
    readonly targetApi: DumpTargetApi;
    readonly targetResponse: Result<
      OperationOk<TTargetScalar | Stream<TTargetEvent, OperationStreamError>>,
      OperationError<unknown>
    >;
    readonly decodeScalar?: (scalar: TTargetScalar) => ImageTranslationResult<CanonicalImageResponse>;
    readonly createCollector: () => ImageStreamCollector<TTargetEvent>;
    readonly dumpFrameEvent?: (event: TTargetEvent) => unknown;
    readonly encodeStreamItem: (canonical: CanonicalImageResponse) => TSourceItem;
    readonly translateError: (status: number, body: unknown) => { readonly status: number; readonly body: TSourceError } | undefined;
    readonly renderStreamError: (status: number, message: string) => TSourceStreamError;
  },
): {
  readonly response: Result<
    OperationOk<Stream<TSourceItem | TSourceStreamError, OperationStreamError>>,
    OperationError<TSourceError>
  >;
  readonly upstreamTranslation: UpstreamTranslationMeta;
} => {
  const {
    targetApi,
    targetResponse,
    decodeScalar,
    createCollector,
    dumpFrameEvent,
    encodeStreamItem,
    translateError,
    renderStreamError,
  } = options;

  if (!targetResponse.ok) {
    return translateUpstreamError<TSourceError>(targetResponse.error, { targetApi, translateError });
  }

  const { head, body } = targetResponse.value;
  if (!isStream(body)) {
    if (decodeScalar === undefined) {
      throw new Error(`adaptImageTargetToStream(${targetApi}): received scalar target response without decodeScalar`);
    }
    const decoded = decodeScalar(body);
    const event = decoded.ok
      ? encodeStreamItem(decoded.value)
      : renderStreamError(502, decoded.message);
    return {
      response: operationOk(
        head,
        createStream(scope, () => (async function* (): AsyncGenerator<Result<TSourceItem | TSourceStreamError, OperationStreamError>> {
          yield ok(event);
        })()),
      ),
      upstreamTranslation: { targetApi },
    };
  }

  return {
    response: operationOk(
      head,
      collectImageTargetStreamToEvent(scope, body, {
        createCollector,
        ...(dumpFrameEvent !== undefined ? { dumpFrameEvent } : {}),
        encodeStreamItem,
        renderStreamError,
      }),
    ),
    upstreamTranslation: { targetApi },
  };
};
