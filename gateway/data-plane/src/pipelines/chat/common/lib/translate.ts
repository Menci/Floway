import {
  bridgeTranslatedStream,
  translateUpstreamError,
  type GatewayCoreOutput,
  type GatewayServices,
  type UpstreamTranslationMeta,
} from '../../../common/index.ts';
import type { ChatTargetApi } from '../target.ts';
import { sidecarCodecFactoryFor } from './codecs.ts';
import { SidecarDomain } from './sidecar-codec.ts';
import type {
  Err,
  StageScope,
  Stream,
} from '@floway-dev/pipeline';
import type { TranslateInputError, TranslateOptions, TranslateTrip } from '@floway-dev/translate';
import {
  operationOk,
  type OperationError,
  type OperationStreamError,
  type ProtocolError,
  type ProtocolOpMap,
  type ProtocolResponse,
  type ProtocolStreamEvent,
  type UpstreamModel,
} from '@floway-dev/upstream';

export const buildChatTranslateOptions = (
  model: UpstreamModel,
  scope: StageScope<GatewayServices>,
): TranslateOptions => {
  const fallbackMaxTokensOption = model.options.anthropicMessagesFallbackMaxTokens;
  const fallbackMaxOutputTokens = 'value' in fallbackMaxTokensOption
    ? Number(fallbackMaxTokensOption.value)
    : model.limits.max_output_tokens;

  const clientSettings = scope.services.auth.clientSettings;
  return {
    sidecarCodec: sidecarCodecFactoryFor(scope.services.auth).codecFor(SidecarDomain.TranslatedAssistantTurn),
    fileStore: scope.services.fileStore,
    fallbackModel: model.id,
    budgetToEffortThresholds: model.options.budgetToEffortThresholds,
    openaiChatCompletionsToolResultMedia: model.options.openaiChatCompletionsToolResultMedia,
    geminiGenerateContentMissingThoughtSignature: model.options.geminiGenerateContentMissingThoughtSignature,
    openaiChatCompletionsReasoningTextField: clientSettings.openaiChatCompletionsReasoningTextField.value,
    openaiChatCompletionsRoundTripSidecar: clientSettings.openaiChatCompletionsRoundTripSidecar.value,
    fallbackMaxOutputTokens,
  };
};

// Adapts `@floway-dev/translate`'s ProtocolFrame streaming trip across a
// target branch boundary. Per-attempt translation metadata (`targetApi`
// and verbatim target-protocol error envelopes) returns through Space as
// `upstreamTranslation` so `applyTranslationDumpStage` above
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
    readonly payload: ProtocolOpMap[SourceOp]['request']['payload'];
    readonly scope: StageScope<GatewayServices>;
    readonly translate: (
      payload: ProtocolOpMap[SourceOp]['request']['payload'],
      options: TranslateOptions,
    ) => Promise<
      | TranslateTrip<
        ProtocolOpMap[TargetOp]['request']['payload'],
        ProtocolStreamEvent<SourceOp>,
        ProtocolStreamEvent<TargetOp>
      >
      | TranslateInputError
    >;
    readonly renderInputError: (error: TranslateInputError) => Err<OperationError<ProtocolError<SourceOp>>>;
    readonly callTarget: (targetPayload: ProtocolOpMap[TargetOp]['request']['payload']) => Promise<TargetRes>;
  },
): Promise<
  | { readonly response: Err<OperationError<ProtocolError<SourceOp>>> }
  | (Omit<TargetRes, 'response'>
    & GatewayCoreOutput<SourceOp>
    & { readonly upstreamTranslation?: UpstreamTranslationMeta })
> => {
  const { scope, model, targetApi } = options;
  const translateOptions = buildChatTranslateOptions(model, scope);

  const trip = await options.translate(options.payload, translateOptions);
  if (trip.type === 'input-error') {
    return { response: options.renderInputError(trip) };
  }

  const targetRes = await options.callTarget(trip.target);

  if (targetRes.response.ok) {
    const { head, body } = targetRes.response.value;
    const targetStream = body as Stream<ProtocolStreamEvent<TargetOp>, OperationStreamError>;
    const translatedStream = bridgeTranslatedStream(scope, targetStream, {
      translateEvents: trip.events,
      unwrapTargetEvent: event => event,
      wrapSourceEvent: event => event,
    });

    return {
      ...targetRes,
      upstreamTranslation: { targetApi },
      response: operationOk(head, translatedStream as ProtocolResponse<SourceOp>),
    };
  }

  if ((options.sourceApi as ChatTargetApi) === (options.targetApi as ChatTargetApi)) {
    return targetRes as Omit<TargetRes, 'response'> & GatewayCoreOutput<SourceOp>;
  }

  return {
    ...targetRes,
    ...translateUpstreamError<ProtocolError<SourceOp>>(targetRes.response.error, {
      targetApi,
      translateError: trip.error,
    }),
  };
};
