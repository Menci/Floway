import { SidecarDomain } from './sidecar-codec.ts';
import { serializeBufferedHttpResponseBody } from '../../../common/lib/http-body.ts';
import { gatewayCoreSpaces, type GatewayServices } from '../../../common/space.ts';
import { CHAT_BODY_RESPONSE, type ChatTargetApi } from '../space.ts';
import {
  err,
  headersToPlainEntries,
  ok,
  required,
  transformStream,
  type Result,
  type StageScope,
  type Stream,
} from '@floway-dev/pipeline';
import {
  doneFrame,
  encodeJsonBody,
  eventFrame,
  type ProtocolFrame,
} from '@floway-dev/protocols/common';
import type { TranslateInputError, TranslateOptions, TranslateTrip } from '@floway-dev/translate';
import type {
  HttpResponseHead,
  HttpTransportFailure,
  OperationError,
  OperationErrorResponse,
  UpstreamModel,
  UpstreamOperationError,
  UpstreamProtocolError,
  UpstreamRequestPayload,
  UpstreamSnapshot,
  UpstreamStreamError,
  UpstreamStreamEvent,
} from '@floway-dev/upstream';

const translateEdges = Object.freeze({
  anthropicMessages: {
    space: gatewayCoreSpaces.anthropicMessages,
    request: {
      provides: {
        payload: required,
        anthropicBeta: required,
      },
    },
    response: {
      needs: CHAT_BODY_RESPONSE,
      provides: CHAT_BODY_RESPONSE,
    },
  },
  geminiGenerateContent: {
    space: gatewayCoreSpaces.geminiGenerateContent,
    request: {
      provides: {
        payload: required,
      },
    },
    response: {
      needs: CHAT_BODY_RESPONSE,
      provides: CHAT_BODY_RESPONSE,
    },
  },
  openaiChatCompletions: {
    space: gatewayCoreSpaces.openaiChatCompletions,
    request: {
      provides: {
        payload: required,
      },
    },
    response: {
      needs: CHAT_BODY_RESPONSE,
      provides: CHAT_BODY_RESPONSE,
    },
  },
  openaiResponses: {
    space: gatewayCoreSpaces.openaiResponses,
    request: {
      provides: {
        payload: required,
      },
    },
    response: {
      needs: CHAT_BODY_RESPONSE,
      provides: CHAT_BODY_RESPONSE,
    },
  },
} as const);

export const createTranslateEdge = <TargetOp extends ChatTargetApi>(
  targetOp: TargetOp,
): (typeof translateEdges)[TargetOp] => translateEdges[targetOp];

export interface TranslationTargetResponse<TargetOp extends ChatTargetApi> {
  readonly 'outbound.http.head': Result<HttpResponseHead, HttpTransportFailure>;
  readonly 'outbound.http.dialStartedAt'?: number;
  readonly response: Result<
    Stream<UpstreamStreamEvent<TargetOp>, UpstreamStreamError>,
    UpstreamOperationError<TargetOp>
  >;
}

export interface PairwiseTranslationOptions<
  SourceOp extends ChatTargetApi,
  TargetOp extends ChatTargetApi,
  TargetRes extends TranslationTargetResponse<TargetOp>,
> {
  readonly sourceApi: SourceOp;
  readonly targetApi: TargetOp;
  readonly upstream: UpstreamSnapshot;
  readonly model: UpstreamModel;
  readonly payload: UpstreamRequestPayload<SourceOp>;
  readonly scope: StageScope<GatewayServices>;
  readonly translate: (
    payload: UpstreamRequestPayload<SourceOp>,
    options: TranslateOptions,
  ) => Promise<
    | TranslateTrip<
      UpstreamRequestPayload<TargetOp>,
      UpstreamStreamEvent<SourceOp>,
      UpstreamStreamEvent<TargetOp>
    >
    | TranslateInputError
  >;
  readonly renderInputError: (error: TranslateInputError) => OperationErrorResponse<UpstreamProtocolError<SourceOp>>;
  readonly callTarget: (targetPayload: UpstreamRequestPayload<TargetOp>) => Promise<TargetRes>;
}

export type PairwiseTranslationResponse<
  SourceOp extends ChatTargetApi,
  TargetRes,
> =
  | OperationErrorResponse<UpstreamProtocolError<SourceOp>>
  | (Omit<TargetRes, 'response' | 'outbound.http.head'> & {
    readonly 'outbound.http.head': Result<HttpResponseHead, HttpTransportFailure>;
    readonly response: Result<
      Stream<UpstreamStreamEvent<SourceOp>, UpstreamStreamError>,
      UpstreamOperationError<SourceOp>
    >;
  });

const dumpBytesForError = (error: Extract<OperationError<unknown>, { readonly kind: 'protocol' | 'raw' }>): Uint8Array | null =>
  error.kind === 'protocol'
    ? encodeJsonBody(error.error)
    : serializeBufferedHttpResponseBody(error.body);

// Adapts `@floway-dev/translate`'s ProtocolFrame streaming trip directly across
// a cross-space branch boundary, capturing target-protocol upstream frames and
// error envelopes onto the per-run dump collector only on translated turns.
export const executePairwiseTranslation = async <
  SourceOp extends ChatTargetApi,
  TargetOp extends ChatTargetApi,
  TargetRes extends TranslationTargetResponse<TargetOp>,
>(
  options: PairwiseTranslationOptions<SourceOp, TargetOp, TargetRes>,
): Promise<PairwiseTranslationResponse<SourceOp, TargetRes>> => {
  const { scope, upstream, model, targetApi } = options;
  const translateOptions: TranslateOptions = {
    sidecarCodec: scope.services.sidecarCodecFactory.codecFor(SidecarDomain.TranslatedAssistantTurn),
    fallbackModel: model.id,
    ...(model.limits.max_output_tokens !== undefined
      ? { fallbackMaxOutputTokens: model.limits.max_output_tokens }
      : {}),
  };

  const trip = await options.translate(options.payload, translateOptions);
  if (trip.type === 'input-error') {
    scope.services.dump?.error('gateway', upstream.id);
    return options.renderInputError(trip);
  }

  scope.services.dump?.setUpstreamTargetApi(targetApi);
  const targetRes = await options.callTarget(trip.target);

  if (targetRes.response.ok) {
    const targetStream = targetRes.response.value;
    const translatedStream = transformStream(scope, targetStream, (reader, producer) =>
      (async function* (): AsyncGenerator<Result<UpstreamStreamEvent<SourceOp>, UpstreamStreamError>> {
        let sourceErr: UpstreamStreamError | null = null;
        let targetDrained = false;
        const targetFrames = (async function* (): AsyncGenerator<ProtocolFrame<UpstreamStreamEvent<TargetOp>>> {
          for await (const item of reader) {
            if (producer.disposeSignal.aborted) return;
            if (!item.ok) {
              sourceErr = item.error;
              while (!producer.disposeSignal.aborted && !(await reader.next()).done) {
                // Drain to native EOF so target egress metering settles before teardown.
              }
              targetDrained = true;
              return;
            }
            const frame = eventFrame(item.value);
            producer.services.dump?.upstreamFrame(frame);
            yield frame;
          }
          targetDrained = true;
          if (producer.disposeSignal.aborted) return;
          const done = doneFrame();
          producer.services.dump?.upstreamFrame(done);
          yield done;
        })();

        try {
          for await (const frame of trip.events(targetFrames)) {
            if (producer.disposeSignal.aborted) return;
            if (sourceErr !== null) break;
            if (frame.type === 'done') {
              while (!targetDrained && !producer.disposeSignal.aborted && !(await reader.next()).done) {
                // Drain to native EOF so target egress metering settles as succeeded
                // before `finally` calls `reader.discard()`.
              }
              return;
            }
            yield ok(frame.event);
          }
          if (producer.disposeSignal.aborted) return;
          if (sourceErr !== null) {
            yield err(sourceErr);
          }
        } catch (error) {
          if (producer.disposeSignal.aborted) return;
          // If the target stream already delivered an ordinary Err, surface
          // that Err rather than converting EOF-triggered translator failure
          // into a live stream panic.
          if (sourceErr !== null) {
            yield err(sourceErr);
            return;
          }
          throw error;
        } finally {
          reader.discard();
        }
      })());

    return {
      ...targetRes,
      response: ok(translatedStream),
    };
  }

  const upstreamError = targetRes.response.error;
  if (upstreamError.kind === 'transport' || upstreamError.kind === 'aborted') {
    return {
      ...targetRes,
      response: err(upstreamError),
    };
  }

  const headResult = targetRes['outbound.http.head'];
  if (!headResult.ok) {
    throw new Error(`Invariant broken: ${upstreamError.kind} error arrived without outbound.http.head`);
  }

  const { status, headers: rawHeaders } = headResult.value;
  if (targetRes['outbound.http.dialStartedAt'] !== undefined) {
    scope.services.dump?.upstreamApiError({
      status,
      headers: headersToPlainEntries(rawHeaders),
      body: dumpBytesForError(upstreamError),
    });

    const jsonBody = upstreamError.kind === 'protocol'
      ? upstreamError.error
      : upstreamError.body.kind === 'json'
        ? upstreamError.body.value
        : undefined;
    if (jsonBody !== undefined) {
      const rewritten = trip.error(status, jsonBody);
      if (rewritten !== undefined) {
        return {
          ...targetRes,
          'outbound.http.head': rewritten.status === status
            ? headResult
            : ok({ status: rewritten.status, headers: rawHeaders }),
          response: err({
            kind: 'protocol',
            error: rewritten.body as UpstreamProtocolError<SourceOp>,
          }),
        };
      }
    }
  }

  return {
    ...targetRes,
    response: err(upstreamError.kind === 'raw'
      ? upstreamError
      : { kind: 'raw', body: { kind: 'json', value: upstreamError.error } }),
  };
};
