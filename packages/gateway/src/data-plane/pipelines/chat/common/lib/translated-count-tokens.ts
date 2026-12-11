import type { DumpTargetApi } from '../../../../../dump/types.ts';
import { serializeBufferedHttpResponseBody } from '../../../common/lib/http-body.ts';
import type { UpstreamTranslationMeta } from '../../../common/space.ts';
import {
  err,
  headersToPlainEntries,
  type Result,
} from '@floway-dev/pipeline';
import {
  encodeJsonBody,
  isJsonObject,
  type JsonObject,
} from '@floway-dev/protocols/common';
import type { TranslateTrip } from '@floway-dev/translate';
import {
  formatBufferedBodySnippet,
  operationOk,
  type OperationError,
  type OperationOk,
} from '@floway-dev/upstream';

interface TranslatedCountTokensResult<TValue = Record<string, unknown>, TError = unknown> {
  readonly response: Result<OperationOk<TValue>, OperationError<TError>>;
  readonly upstreamTranslation?: UpstreamTranslationMeta;
}

// Shared response reshaper for cross-protocol `count_tokens` (Anthropic
// Messages <-> Gemini GenerateContent): every `protocol` or `raw` error from
// the target pipeline is in target-protocol shape and returns verbatim error
// envelope metadata via `upstreamTranslation` alongside translated errors.
export const reshapeTranslatedCountTokens = <
  TTargetValue extends Record<string, unknown>,
  TSourceValue,
  TSourceError,
>(
  target: TranslatedCountTokensResult<TTargetValue>,
  options: {
    readonly targetApi: DumpTargetApi;
    readonly translateError: TranslateTrip<unknown, unknown, unknown>['error'];
    readonly fallbackErrorBody?: (status: number, message: string) => TSourceError;
    readonly invalidResponseError: (message: string) => TSourceError;
    readonly extractCount: (decoded: JsonObject) => unknown;
    readonly encodeCount: (count: number) => TSourceValue;
  },
): TranslatedCountTokensResult<TSourceValue, TSourceError> => {
  const { response: targetResponse } = target;
  const { targetApi } = options;

  if (!targetResponse.ok) {
    const upstreamError = targetResponse.error;
    if (upstreamError.kind === 'transport' || upstreamError.kind === 'aborted') {
      return {
        response: err(upstreamError),
        upstreamTranslation: { targetApi },
      };
    }

    const { status, headers: rawHeaders } = upstreamError.head;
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
      const translated = options.translateError(status, jsonBody);
      if (translated !== undefined) {
        const effectiveHead = translated.status === status
          ? upstreamError.head
          : { status: translated.status, headers: rawHeaders };
        return {
          response: err({
            kind: 'protocol',
            head: effectiveHead,
            error: translated.body as TSourceError,
          }),
          upstreamTranslation,
        };
      }
    }

    if (options.fallbackErrorBody !== undefined) {
      const text = upstreamError.kind === 'raw'
        ? (upstreamError.body.kind === 'text' ? upstreamError.body.text.trim() : formatBufferedBodySnippet(upstreamError.body))
        : JSON.stringify(upstreamError.error);
      return {
        response: err({
          kind: 'protocol',
          head: upstreamError.head,
          error: options.fallbackErrorBody(status, text || 'Upstream token counting request failed.'),
        }),
        upstreamTranslation,
      };
    }

    return {
      response: err(upstreamError.kind === 'raw'
        ? upstreamError
        : { kind: 'raw', head: upstreamError.head, body: { kind: 'json', value: upstreamError.error } }),
      upstreamTranslation,
    };
  }

  const { head, value: decoded } = targetResponse.value;
  const count = isJsonObject(decoded) ? options.extractCount(decoded) : undefined;
  if (typeof count !== 'number') {
    return {
      response: err({
        kind: 'protocol',
        head: { status: 502, headers: head.headers },
        error: options.invalidResponseError('Invalid upstream token counting response.'),
      }),
      upstreamTranslation: { targetApi },
    };
  }

  return {
    response: operationOk(head, options.encodeCount(count)),
    upstreamTranslation: { targetApi },
  };
};
