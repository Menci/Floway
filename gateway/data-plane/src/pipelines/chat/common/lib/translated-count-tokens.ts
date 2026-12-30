import {
  protocolError,
  translateUpstreamError,
  type GatewayServices,
  type UpstreamTranslationMeta,
} from '../../../common/index.ts';
import type { CountTokensTargetApi } from '../target.ts';
import { sidecarCodecFactoryFor } from './codecs.ts';
import { SidecarDomain } from './sidecar-codec.ts';
import { readSafeJsonInteger } from '@floway-dev/json-shared';
import type { Err, Result, StageScope } from '@floway-dev/pipeline';
import type { AnthropicMessagesCountTokensResultEx } from '@floway-dev/protocols/anthropic-messages';
import type { GeminiGenerateContentCountTokensResult } from '@floway-dev/protocols/gemini-generate-content';
import type { OpenAIResponsesInputTokensResultEx } from '@floway-dev/protocols/openai-responses';
import type { TranslateInputError, TranslateOptions, TranslateTrip } from '@floway-dev/translate';
import {
  operationOk,
  type OperationError,
  type OperationOk,
  type UpstreamModel,
} from '@floway-dev/upstream';

interface CountTokensTargetValueMap {
  readonly openaiResponses: OpenAIResponsesInputTokensResultEx;
  readonly anthropicMessages: AnthropicMessagesCountTokensResultEx;
  readonly geminiGenerateContent: GeminiGenerateContentCountTokensResult;
}

interface TranslatedCountTokensResult<TValue, TError = unknown> {
  readonly response: Result<OperationOk<TValue>, OperationError<TError>>;
  readonly upstreamTranslation?: UpstreamTranslationMeta;
}

const extractTargetTokenCount = <TargetApi extends CountTokensTargetApi>(
  targetApi: TargetApi,
  body: CountTokensTargetValueMap[TargetApi],
): number | undefined => {
  if (targetApi === 'geminiGenerateContent') {
    const { totalTokens } = body as GeminiGenerateContentCountTokensResult;
    return readSafeJsonInteger(totalTokens);
  }
  if (targetApi === 'openaiResponses') {
    const { input_tokens } = body as OpenAIResponsesInputTokensResultEx;
    return readSafeJsonInteger(input_tokens);
  }
  // Anthropic emits `{ input_tokens }`; Copilot's translated count emits `{ total_tokens }`.
  const { input_tokens, total_tokens } = body as AnthropicMessagesCountTokensResultEx;
  return readSafeJsonInteger(input_tokens) ?? readSafeJsonInteger(total_tokens);
};

// Shared response reshaper for cross-protocol token counting: every
// `protocol` or `raw` error from the target pipeline is in target-protocol
// shape and returns verbatim error envelope metadata via `upstreamTranslation`
// alongside translated errors.
export const reshapeTranslatedCountTokens = <
  TargetApi extends CountTokensTargetApi,
  TSourceValue,
  TSourceError,
>(
  target: TranslatedCountTokensResult<CountTokensTargetValueMap[TargetApi]>,
  options: {
    readonly targetApi: TargetApi;
    readonly translateError: TranslateTrip<unknown, unknown, unknown>['error'];
    readonly fallbackErrorBody?: (status: number, message: string) => TSourceError;
    readonly invalidResponseError: (message: string) => TSourceError;
    readonly encodeCount: (count: number) => TSourceValue;
  },
): TranslatedCountTokensResult<TSourceValue, TSourceError> => {
  const { response: targetResponse } = target;
  const { targetApi } = options;

  if (!targetResponse.ok) {
    return translateUpstreamError(targetResponse.error, {
      targetApi,
      translateError: options.translateError,
      ...(options.fallbackErrorBody !== undefined ? { fallbackErrorBody: options.fallbackErrorBody } : {}),
      fallbackEmptyMessage: 'Upstream token counting request failed.',
    });
  }

  const { head, body } = targetResponse.value;
  const count = extractTargetTokenCount(targetApi, body);
  if (count === undefined) {
    return {
      response: protocolError(502, options.invalidResponseError('Invalid upstream token counting response.'), head.headers),
      upstreamTranslation: { targetApi },
    };
  }

  return {
    response: operationOk(head, options.encodeCount(count)),
    upstreamTranslation: { targetApi },
  };
};

// Cross-protocol token-counting counterpart to `executePairwiseTranslation`:
// seals translation option assembly, input-error short-circuiting, target
// dispatch, and count/error reshaping behind one call per translated branch.
export const executeTranslatedCountTokens = async <
  TargetApi extends CountTokensTargetApi,
  TSourceValue,
  TSourceError,
  TTargetPayload,
  TTargetRes extends TranslatedCountTokensResult<CountTokensTargetValueMap[TargetApi]>,
>(
  options: {
    readonly targetApi: TargetApi;
    readonly model: UpstreamModel;
    readonly scope: StageScope<GatewayServices>;
    readonly translate: (
      translateOptions: TranslateOptions,
    ) => Promise<
      | Pick<TranslateTrip<TTargetPayload, never, never>, 'type' | 'target' | 'error'>
      | TranslateInputError
    >;
    readonly renderInputError: (error: TranslateInputError) => Err<OperationError<TSourceError>>;
    readonly callTarget: (targetPayload: TTargetPayload) => Promise<TTargetRes>;
    readonly fallbackErrorBody?: (status: number, message: string) => TSourceError;
    readonly invalidResponseError: (message: string) => TSourceError;
    readonly encodeCount: (count: number) => TSourceValue;
  },
): Promise<
  | { readonly response: Err<OperationError<TSourceError>> }
  | (Omit<TTargetRes, 'response'> & TranslatedCountTokensResult<TSourceValue, TSourceError>)
> => {
  const { scope, model, targetApi } = options;
  const translateOptions: TranslateOptions = {
    sidecarCodec: sidecarCodecFactoryFor(scope.services.auth).codecFor(SidecarDomain.TranslatedAssistantTurn),
    fileStore: scope.services.fileStore,
    fallbackModel: model.id,
    budgetToEffortThresholds: model.options.budgetToEffortThresholds,
    ...(model.limits.max_output_tokens !== undefined
      ? { fallbackMaxOutputTokens: model.limits.max_output_tokens }
      : {}),
  };

  const trip = await options.translate(translateOptions);
  if (trip.type === 'input-error') {
    return { response: options.renderInputError(trip) };
  }

  const targetRes = await options.callTarget(trip.target);
  const reshaped = reshapeTranslatedCountTokens(targetRes, {
    targetApi,
    translateError: trip.error,
    ...(options.fallbackErrorBody !== undefined ? { fallbackErrorBody: options.fallbackErrorBody } : {}),
    invalidResponseError: options.invalidResponseError,
    encodeCount: options.encodeCount,
  });

  return {
    ...targetRes,
    ...reshaped,
  };
};
