import { SidecarDomain } from './sidecar-codec.ts';
import { gatewayCoreSpaces, type GatewayServices } from '../../../common/space.ts';
import { CHAT_BODY_RESPONSE, type ChatTargetApi } from '../space.ts';
import {
  err,
  headersFromWebHeaders,
  headersToPlainEntries,
  ok,
  required,
  transformStream,
  type Result,
  type StageScope,
  type Stream,
} from '@floway-dev/pipeline';
import { doneFrame, eventFrame, type ProtocolFrame } from '@floway-dev/protocols/common';
import type { TranslateInputError, TranslateOptions, TranslateTrip } from '@floway-dev/translate';
import {
  jsonUpstreamError,
  upstreamOk,
  type UpstreamError,
  type UpstreamModel,
  type UpstreamOk,
  type UpstreamRequestPayload,
  type UpstreamSnapshot,
  type UpstreamStreamError,
  type UpstreamStreamEvent,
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
  readonly response: Result<
    UpstreamOk<Stream<UpstreamStreamEvent<TargetOp>, UpstreamStreamError>>,
    UpstreamError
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
  readonly renderInputError: (error: TranslateInputError) => UpstreamError;
  readonly callTarget: (targetPayload: UpstreamRequestPayload<TargetOp>) => Promise<TargetRes>;
}

export type PairwiseTranslationResponse<
  SourceOp extends ChatTargetApi,
  TargetRes,
> =
  | {
    readonly response: Result<
      UpstreamOk<Stream<UpstreamStreamEvent<SourceOp>, UpstreamStreamError>>,
      UpstreamError
    >;
  }
  | (Omit<TargetRes, 'response'> & {
    readonly response: Result<
      UpstreamOk<Stream<UpstreamStreamEvent<SourceOp>, UpstreamStreamError>>,
      UpstreamError
    >;
  });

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
    return {
      response: err(options.renderInputError(trip)),
    };
  }

  scope.services.dump?.setUpstreamTargetApi(targetApi);
  const targetRes = await options.callTarget(trip.target);

  if (targetRes.response.ok) {
    const { head, value: targetStream, usageModelKey } = targetRes.response.value;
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
      response: upstreamOk(head, translatedStream, usageModelKey),
    };
  }

  const upstreamError = targetRes.response.error;
  if (upstreamError.kind === 'http') {
    const { status, headers: rawHeaders } = upstreamError.head;
    const wireLines = headersToPlainEntries(rawHeaders);
    scope.services.dump?.upstreamApiError({
      status,
      headers: wireLines,
      body: upstreamError.body,
    });
    const rewritten = trip.error(status, new Headers(wireLines), upstreamError.body);
    if (rewritten !== undefined) {
      return {
        ...targetRes,
        response: err(jsonUpstreamError(
          'http',
          rewritten.status,
          rewritten.body,
          headersFromWebHeaders(rewritten.headers),
        )),
      };
    }
  }
  return {
    ...targetRes,
    response: err(upstreamError),
  };
};
