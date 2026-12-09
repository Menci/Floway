import type { DumpAccumulator } from '../../../../../dump/accumulator.ts';
import { serializeBufferedHttpResponseBody } from '../../../common/lib/http-body.ts';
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

export interface ReshapeTranslatedCountTokensOptions<TSourceError> {
  readonly translateError: TranslateTrip<unknown, unknown, unknown>['error'];
  readonly fallbackErrorBody?: (status: number, message: string) => TSourceError;
  readonly invalidResponseError: (message: string) => TSourceError;
  readonly extractCount: (decoded: JsonObject) => unknown;
  readonly encodeCount: (count: number) => Record<string, unknown>;
  readonly dump?: DumpAccumulator | null;
}

export interface TranslatedCountTokensTargetResult {
  readonly 'outbound.http.head': Result<HttpResponseHead, HttpTransportFailure>;
  readonly 'outbound.http.dialStartedAt'?: number;
  readonly response: Result<Record<string, unknown>, OperationError<unknown>>;
}

export interface TranslatedCountTokensOutput<TSourceError> {
  readonly 'outbound.http.head': Result<HttpResponseHead, HttpTransportFailure>;
  readonly 'outbound.http.dialStartedAt'?: number;
  readonly response: Result<Record<string, unknown>, OperationError<TSourceError>>;
}

// Shared response reshaper for cross-protocol `count_tokens` (Anthropic
// Messages <-> Gemini GenerateContent): translates target error envelopes
// while capturing verbatim upstream errors onto the dump, and extracts/re-encodes
// the token count on success.
export const reshapeTranslatedCountTokens = <TSourceError>(
  target: TranslatedCountTokensTargetResult,
  options: ReshapeTranslatedCountTokensOptions<TSourceError>,
): TranslatedCountTokensOutput<TSourceError> => {
  const { 'outbound.http.head': headResult, 'outbound.http.dialStartedAt': dialStartedAt, response: targetResponse } = target;
  const dialFields = dialStartedAt === undefined ? {} : { 'outbound.http.dialStartedAt': dialStartedAt };

  if (!targetResponse.ok) {
    const upstreamError = targetResponse.error;
    if (upstreamError.kind === 'transport' || upstreamError.kind === 'aborted') {
      return {
        'outbound.http.head': headResult,
        ...dialFields,
        response: err(upstreamError),
      };
    }

    if (!headResult.ok) {
      throw new Error(`Invariant broken: ${upstreamError.kind} error arrived without outbound.http.head`);
    }

    const { status, headers: rawHeaders } = headResult.value;

    if (dialStartedAt !== undefined) {
      options.dump?.upstreamApiError({
        status,
        headers: headersToPlainEntries(rawHeaders),
        body: upstreamError.kind === 'protocol'
          ? encodeJsonBody(upstreamError.error)
          : serializeBufferedHttpResponseBody(upstreamError.body),
      });
    }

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
          ...dialFields,
          response: err({
            kind: 'protocol',
            error: translated.body as TSourceError,
          }),
        };
      }
    }

    if (options.fallbackErrorBody !== undefined) {
      const text = upstreamError.kind === 'raw'
        ? (upstreamError.body.kind === 'text' ? upstreamError.body.text.trim() : formatBufferedBodySnippet(upstreamError.body))
        : JSON.stringify(upstreamError.error);
      return {
        'outbound.http.head': headResult,
        ...dialFields,
        response: err({
          kind: 'protocol',
          error: options.fallbackErrorBody(status, text || 'Upstream token counting request failed.'),
        }),
      };
    }

    return {
      'outbound.http.head': headResult,
      ...dialFields,
      response: err(upstreamError.kind === 'raw'
        ? upstreamError
        : { kind: 'raw', body: { kind: 'json', value: upstreamError.error } }),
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
      ...dialFields,
      response: err({
        kind: 'protocol',
        error: options.invalidResponseError('Invalid upstream token counting response.'),
      }),
    };
  }

  return {
    'outbound.http.head': headResult,
    ...dialFields,
    response: ok(options.encodeCount(count)),
  };
};
