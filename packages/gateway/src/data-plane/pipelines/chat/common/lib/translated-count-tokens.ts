import type { DumpTargetApi } from '../../../../../dump/types.ts';
import { serializeBufferedHttpResponseBody } from '../../../common/lib/http-body.ts';
import type { UpstreamTranslationMeta } from '../../../common/space.ts';
import {
  err,
  headersToPlainEntries,
  ok,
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
  type HttpResponseHead,
  type HttpTransportFailure,
  type OperationError,
} from '@floway-dev/upstream';

interface TranslatedCountTokensResult<TError = unknown> {
  readonly 'outbound.http.head': Result<HttpResponseHead, HttpTransportFailure>;
  readonly response: Result<Record<string, unknown>, OperationError<TError>>;
  readonly upstreamTranslation?: UpstreamTranslationMeta;
}

// Shared response reshaper for cross-protocol `count_tokens` (Anthropic
// Messages <-> Gemini GenerateContent): every `protocol` or `raw` error from
// the target pipeline is in target-protocol shape and returns verbatim error
// envelope metadata via `upstreamTranslation` alongside translated errors.
export const reshapeTranslatedCountTokens = <TSourceError>(
  target: TranslatedCountTokensResult,
  options: {
    readonly targetApi: DumpTargetApi;
    readonly translateError: TranslateTrip<unknown, unknown, unknown>['error'];
    readonly fallbackErrorBody?: (status: number, message: string) => TSourceError;
    readonly invalidResponseError: (message: string) => TSourceError;
    readonly extractCount: (decoded: JsonObject) => unknown;
    readonly encodeCount: (count: number) => Record<string, unknown>;
  },
): TranslatedCountTokensResult<TSourceError> => {
  const { 'outbound.http.head': headResult, response: targetResponse } = target;
  const { targetApi } = options;

  if (!targetResponse.ok) {
    const upstreamError = targetResponse.error;
    if (upstreamError.kind === 'transport' || upstreamError.kind === 'aborted') {
      return {
        'outbound.http.head': headResult,
        response: err(upstreamError),
        upstreamTranslation: { targetApi },
      };
    }

    if (!headResult.ok) {
      throw new Error(`Invariant broken: ${upstreamError.kind} error arrived without outbound.http.head`);
    }

    const { status, headers: rawHeaders } = headResult.value;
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
        return {
          'outbound.http.head': translated.status === status
            ? headResult
            : ok({ status: translated.status, headers: rawHeaders }),
          response: err({
            kind: 'protocol',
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
        'outbound.http.head': headResult,
        response: err({
          kind: 'protocol',
          error: options.fallbackErrorBody(status, text || 'Upstream token counting request failed.'),
        }),
        upstreamTranslation,
      };
    }

    return {
      'outbound.http.head': headResult,
      response: err(upstreamError.kind === 'raw'
        ? upstreamError
        : { kind: 'raw', body: { kind: 'json', value: upstreamError.error } }),
      upstreamTranslation,
    };
  }

  if (!headResult.ok) {
    throw new Error('Invariant broken: successful count_tokens response arrived without outbound.http.head');
  }

  const decoded = targetResponse.value;
  const count = isJsonObject(decoded) ? options.extractCount(decoded) : undefined;
  if (typeof count !== 'number') {
    return {
      'outbound.http.head': ok({ status: 502, headers: headResult.value.headers }),
      response: err({
        kind: 'protocol',
        error: options.invalidResponseError('Invalid upstream token counting response.'),
      }),
      upstreamTranslation: { targetApi },
    };
  }

  return {
    'outbound.http.head': headResult,
    response: ok(options.encodeCount(count)),
    upstreamTranslation: { targetApi },
  };
};
