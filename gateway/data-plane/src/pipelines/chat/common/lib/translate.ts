import { sidecarCodecFactoryFor } from './codecs.ts';
import { SidecarDomain } from './sidecar-codec.ts';
import {
  protocolError,
  serializeBufferedHttpResponseBody,
  type GatewayCoreOutput,
  type GatewayServices,
} from '../../../common/index.ts';
import type {
  ChatTargetApi,
  UpstreamTranslationMeta,
} from '../target.ts';
import type { DumpTargetApi } from '@floway-dev/gateway-contracts';
import {
  createStream,
  err,
  headersToPlainEntries,
  ok,
  type Err,
  type Result,
  type StageScope,
  type Stream,
} from '@floway-dev/pipeline';
import {
  doneFrame,
  encodeJsonBody,
  eventFrame,
  type UnspilledText,
  type ProtocolFrame,
} from '@floway-dev/protocols/common';
import type { TranslateInputError, TranslateOptions, TranslateTrip } from '@floway-dev/translate';
import {
  formatBufferedBodySnippet,
  operationOk,
  rawError,
  type OperationError,
  type OperationStreamError,
  type ProtocolError,
  type ProtocolOpMap,
  type ProtocolResponse,
  type ProtocolStreamEvent,
  type UpstreamModel,
} from '@floway-dev/upstream';

export const translateUpstreamError = <TSourceError>(
  upstreamError: OperationError<unknown>,
  options: {
    readonly targetApi: DumpTargetApi;
    readonly translateError: TranslateTrip<unknown, unknown, unknown>['error'];
    readonly fallbackErrorBody?: (status: number, message: string) => TSourceError;
    readonly fallbackEmptyMessage?: string;
  },
): {
  readonly response: Err<OperationError<TSourceError>>;
  readonly upstreamTranslation: UpstreamTranslationMeta;
} => {
  const { targetApi } = options;
  if (upstreamError.kind === 'transport' || upstreamError.kind === 'aborted') {
    return {
      response: err(upstreamError),
      upstreamTranslation: { targetApi },
    };
  }

  const { status, headers: rawHeaders } = upstreamError.head;
  // Every `protocol` or `raw` error returned by a target-protocol pipeline is
  // in target-protocol shape and flows unconditionally through verbatim error
  // envelope capture and `translateError` translation.
  const upstreamTranslation: UpstreamTranslationMeta = {
    targetApi,
    errorEnvelope: {
      status,
      headers: headersToPlainEntries(rawHeaders),
      body: upstreamError.kind === 'protocol'
        ? encodeJsonBody(upstreamError.error)
        : serializeBufferedHttpResponseBody(upstreamError.body),
    },
  };

  const jsonBody = upstreamError.kind === 'protocol'
    ? upstreamError.error
    : upstreamError.body.kind === 'json'
      ? upstreamError.body.value
      : undefined;
  if (jsonBody !== undefined) {
    const rewritten = options.translateError(status, jsonBody);
    if (rewritten !== undefined) {
      return {
        response: protocolError(rewritten.status, rewritten.body as TSourceError, rawHeaders),
        upstreamTranslation,
      };
    }
  }

  if (options.fallbackErrorBody !== undefined) {
    const text = upstreamError.kind === 'raw'
      ? (upstreamError.body.kind === 'text' ? upstreamError.body.text.trim() : formatBufferedBodySnippet(upstreamError.body))
      : JSON.stringify(upstreamError.error);
    return {
      response: protocolError(
        status,
        options.fallbackErrorBody(status, text || (options.fallbackEmptyMessage ?? 'Upstream request failed.')),
        rawHeaders,
      ),
      upstreamTranslation,
    };
  }

  return {
    response: upstreamError.kind === 'raw'
      ? err(upstreamError)
      : rawError(upstreamError.head, { kind: 'json', value: upstreamError.error }),
    upstreamTranslation,
  };
};

// Adapts `@floway-dev/translate`'s ProtocolFrame streaming trip across a
// cross-space branch boundary. Per-attempt translation metadata (`targetApi`
// and verbatim target-protocol error envelopes) returns through Space as
// `upstreamTranslation` so `applyChatTranslationDumpStage` above
// `runFailoverStage` stamps the dump collector solely for the winning
// candidate; lazy `upstreamFrame()` recording runs only when the winning
// stream is opened.
export const executePairwiseTranslation = async <
  SourceOp extends ChatTargetApi,
  TargetOp extends ChatTargetApi,
  TargetRes extends GatewayCoreOutput<TargetOp>,
>(
  options: {
    readonly sourceApi: SourceOp;
    readonly targetApi: TargetOp;
    readonly model: UpstreamModel;
    readonly payload: UnspilledText<ProtocolOpMap[SourceOp]['request']['payload']>;
    readonly scope: StageScope<GatewayServices>;
    readonly translate: (
      payload: UnspilledText<ProtocolOpMap[SourceOp]['request']['payload']>,
      options: TranslateOptions,
    ) => Promise<
      | TranslateTrip<
        UnspilledText<ProtocolOpMap[TargetOp]['request']['payload']>,
        ProtocolStreamEvent<SourceOp>,
        ProtocolStreamEvent<TargetOp>
      >
      | TranslateInputError
    >;
    readonly renderInputError: (error: TranslateInputError) => Err<OperationError<ProtocolError<SourceOp>>>;
    readonly callTarget: (targetPayload: UnspilledText<ProtocolOpMap[TargetOp]['request']['payload']>) => Promise<TargetRes>;
  },
): Promise<
  | { readonly response: Err<OperationError<ProtocolError<SourceOp>>> }
  | (Omit<TargetRes, 'response'>
    & GatewayCoreOutput<SourceOp>
    & { readonly upstreamTranslation?: UpstreamTranslationMeta })
> => {
  const { scope, model, targetApi } = options;
  const translateOptions: TranslateOptions = {
    sidecarCodec: sidecarCodecFactoryFor(scope.services).codecFor(SidecarDomain.TranslatedAssistantTurn),
    fallbackModel: model.id,
    ...(model.limits.max_output_tokens !== undefined
      ? { fallbackMaxOutputTokens: model.limits.max_output_tokens }
      : {}),
  };

  const trip = await options.translate(options.payload, translateOptions);
  if (trip.type === 'input-error') {
    return { response: options.renderInputError(trip) };
  }

  const targetRes = await options.callTarget(trip.target);

  if (targetRes.response.ok) {
    const { head, body } = targetRes.response.value;
    const targetStream = body as Stream<ProtocolStreamEvent<TargetOp>, OperationStreamError>;
    const translatedStream = createStream(scope, producer =>
      (async function* (): AsyncGenerator<Result<ProtocolStreamEvent<SourceOp>, OperationStreamError>> {
        const reader = producer.open(targetStream);
        let sourceErr: OperationStreamError | null = null;
        let targetDrained = false;
        const targetFrames = (async function* (): AsyncGenerator<ProtocolFrame<ProtocolStreamEvent<TargetOp>>> {
          for await (const item of reader) {
            if (!item.ok) {
              sourceErr = item.error;
              return;
            }
            if (producer.signal.aborted) return;
            const frame = eventFrame(item.value);
            producer.services.dump?.upstreamFrame(frame);
            yield frame;
          }
          targetDrained = true;
          if (producer.signal.aborted) return;
          const done = doneFrame();
          producer.services.dump?.upstreamFrame(done);
          yield done;
        })();

        try {
          for await (const frame of trip.events(targetFrames)) {
            if (sourceErr !== null) break;
            if (producer.signal.aborted) return;
            if (frame.type === 'done') {
              break;
            }
            yield ok(frame.event);
          }
          if (sourceErr !== null) {
            yield err(sourceErr);
            return;
          }
          if (producer.signal.aborted) return;
          // Target translators for terminal-event protocols (`readAnthropicMessagesEvents`
          // on `message_stop` and `readOpenAIResponsesEvents` on terminal response
          // events) return before pulling the final EOF step; drain `reader` to
          // native EOF so target metering settles as succeeded before host teardown
          // aborts the call scope.
          while (!targetDrained && !producer.signal.aborted && !(await reader.next()).done) {
            // Drain remaining tail to native EOF.
          }
        } catch (error) {
          // If the target stream already delivered an ordinary Err, surface
          // that Err rather than converting EOF-triggered translator failure
          // into a live stream panic.
          if (sourceErr !== null) {
            yield err(sourceErr);
            return;
          }
          if (producer.signal.aborted) return;
          throw error;
        } finally {
          reader.discard();
        }
      })(), { moveResources: [targetStream] });

    return {
      ...targetRes,
      upstreamTranslation: { targetApi },
      response: operationOk(head, translatedStream as ProtocolResponse<SourceOp>),
    };
  }

  return {
    ...targetRes,
    ...translateUpstreamError<ProtocolError<SourceOp>>(targetRes.response.error, {
      targetApi,
      translateError: trip.error,
    }),
  };
};
