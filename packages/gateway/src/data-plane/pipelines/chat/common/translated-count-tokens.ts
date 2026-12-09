import type { DumpAccumulator } from '../../../../dump/accumulator.ts';
import {
  filterResponseHeaders,
  protocolErrorHeaders,
  protocolErrorStatus,
} from '../../common/errors.ts';
import { serializeBufferedHttpResponseBody } from '../../common/http-body.ts';
import {
  err,
  headersFromWebHeaders,
  headersToPlainEntries,
  ok,
  setHeader,
  type Result,
} from '@floway-dev/pipeline';
import { isJsonObject, type JsonObject } from '@floway-dev/protocols/common';
import type { TranslateTrip } from '@floway-dev/translate';
import {
  jsonProtocolError,
  type HttpResponseHead,
  type ProtocolError,
  type UpstreamProtocolResponse,
} from '@floway-dev/upstream';

const textDecoder = new TextDecoder();

export type CountTokensUpstreamOp =
  | 'anthropicMessagesCountTokens'
  | 'geminiGenerateContentCountTokens';

export interface ReshapeTranslatedCountTokensOptions {
  readonly translateError: TranslateTrip<unknown, unknown, unknown>['error'];
  readonly fallbackErrorBody?: (status: number, message: string) => unknown;
  readonly extractCount: (decoded: JsonObject) => unknown;
  readonly encodeCount: (count: number) => Record<string, unknown>;
  readonly dump?: DumpAccumulator | null;
}

// Shared response reshaper for cross-protocol `count_tokens` (Anthropic
// Messages <-> Gemini GenerateContent): translates target error envelopes
// while capturing verbatim upstream errors onto the dump, and extracts/re-encodes
// the token count on success.
export const reshapeTranslatedCountTokens = <
  SourceOp extends CountTokensUpstreamOp,
  TargetOp extends CountTokensUpstreamOp,
>(
  targetRes: {
    readonly 'http.head': HttpResponseHead | null;
    readonly response: Result<UpstreamProtocolResponse<TargetOp>, ProtocolError>;
  },
  options: ReshapeTranslatedCountTokensOptions,
): {
  readonly 'http.head': HttpResponseHead | null;
  readonly response: Result<UpstreamProtocolResponse<SourceOp>, ProtocolError>;
} => {
  if (!targetRes.response.ok) {
    const upstreamError = targetRes.response.error;
    const status = protocolErrorStatus(upstreamError, targetRes['http.head']);
    const rawHeaders = protocolErrorHeaders(upstreamError, targetRes['http.head']);
    const wireLines = headersToPlainEntries(rawHeaders);
    const errorBytes = serializeBufferedHttpResponseBody(upstreamError.body);

    if (upstreamError.source === 'upstream') {
      options.dump?.upstreamApiError({
        status,
        headers: wireLines,
        body: errorBytes,
      });
    }

    const bodyBytes = errorBytes ?? new Uint8Array(0);
    const translated = options.translateError(status, new Headers(wireLines), bodyBytes);
    if (translated !== undefined) {
      const headers = setHeader(
        filterResponseHeaders(headersFromWebHeaders(translated.headers), { stripContentType: true }),
        'content-type',
        'application/json',
      );
      return {
        'http.head': targetRes['http.head'],
        response: err({
          source: upstreamError.source,
          status: translated.status,
          headers,
          body: { kind: 'json', value: translated.body },
        }),
      };
    }

    if (options.fallbackErrorBody !== undefined) {
      const text = textDecoder.decode(bodyBytes).trim() || 'Upstream token counting request failed.';
      const headers = setHeader(
        filterResponseHeaders(rawHeaders, { stripContentType: true }),
        'content-type',
        'application/json',
      );
      return {
        'http.head': targetRes['http.head'],
        response: err({
          source: upstreamError.source,
          status,
          headers,
          body: { kind: 'json', value: options.fallbackErrorBody(status, text) },
        }),
      };
    }

    return {
      'http.head': targetRes['http.head'],
      response: err(upstreamError),
    };
  }

  const decoded = targetRes.response.value;
  const count = isJsonObject(decoded) ? options.extractCount(decoded) : undefined;
  if (typeof count !== 'number') {
    return {
      'http.head': targetRes['http.head'],
      response: err(jsonProtocolError(
        502,
        {
          error: {
            message: 'Invalid upstream token counting response.',
            type: 'api_error',
          },
        },
        'upstream',
      )),
    };
  }

  return {
    'http.head': targetRes['http.head'],
    response: ok(options.encodeCount(count)),
  };
};
