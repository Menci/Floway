import { translateUpstreamError } from './translate.ts';
import { protocolError } from '../../../common/index.ts';
import type { UpstreamTranslationMeta } from '../target.ts';
import type { Result } from '@floway-dev/pipeline';
import type { AnthropicMessagesCountTokensResultEx } from '@floway-dev/protocols/anthropic-messages';
import type { GeminiGenerateContentCountTokensResult } from '@floway-dev/protocols/gemini-generate-content';
import type { TranslateTrip } from '@floway-dev/translate';
import {
  operationOk,
  type OperationError,
  type OperationOk,
} from '@floway-dev/upstream';

type CountTokensTargetApi = 'anthropicMessages' | 'geminiGenerateContent';

interface CountTokensTargetValueMap {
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
    return typeof totalTokens === 'number' ? totalTokens : undefined;
  }
  // Anthropic emits `{ input_tokens }`; Copilot's translated count emits `{ total_tokens }`.
  const { input_tokens, total_tokens } = body as AnthropicMessagesCountTokensResultEx;
  if (typeof input_tokens === 'number') return input_tokens;
  return typeof total_tokens === 'number' ? total_tokens : undefined;
};

// Shared response reshaper for cross-protocol `count_tokens` (Anthropic
// Messages <-> Gemini GenerateContent): every `protocol` or `raw` error from
// the target pipeline is in target-protocol shape and returns verbatim error
// envelope metadata via `upstreamTranslation` alongside translated errors.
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
