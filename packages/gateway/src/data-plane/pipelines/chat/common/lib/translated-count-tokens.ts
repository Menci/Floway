import type { DumpAccumulator } from '../../../../../dump/accumulator.ts';
import { filterResponseHeaders } from '../../../common/lib/errors.ts';
import {
  err,
  headersFromWebHeaders,
  headersToPlainEntries,
  type Result,
} from '@floway-dev/pipeline';
import { isJsonObject, type JsonObject } from '@floway-dev/protocols/common';
import type { TranslateTrip } from '@floway-dev/translate';
import {
  jsonUpstreamError,
  upstreamOk,
  type UpstreamError,
  type UpstreamOk,
} from '@floway-dev/upstream';

const textDecoder = new TextDecoder();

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
export const reshapeTranslatedCountTokens = (
  targetResponse: Result<UpstreamOk<Record<string, unknown>>, UpstreamError>,
  options: ReshapeTranslatedCountTokensOptions,
): Result<UpstreamOk<Record<string, unknown>>, UpstreamError> => {
  if (!targetResponse.ok) {
    const upstreamError = targetResponse.error;
    if (upstreamError.kind === 'transport') {
      return err(upstreamError);
    }

    const { status, headers: rawHeaders } = upstreamError.head;
    const wireLines = headersToPlainEntries(rawHeaders);

    if (upstreamError.kind === 'http') {
      options.dump?.upstreamApiError({
        status,
        headers: wireLines,
        body: upstreamError.body,
      });
    }

    const translated = options.translateError(status, new Headers(wireLines), upstreamError.body);
    if (translated !== undefined) {
      const headers = filterResponseHeaders(
        headersFromWebHeaders(translated.headers),
        { stripContentType: true },
      );
      return err(jsonUpstreamError(
        upstreamError.kind,
        translated.status,
        translated.body,
        headers,
      ));
    }

    if (options.fallbackErrorBody !== undefined) {
      const text = textDecoder.decode(upstreamError.body).trim() || 'Upstream token counting request failed.';
      const headers = filterResponseHeaders(rawHeaders, { stripContentType: true });
      return err(jsonUpstreamError(
        upstreamError.kind,
        status,
        options.fallbackErrorBody(status, text),
        headers,
      ));
    }

    return err(upstreamError);
  }

  const { head, value: decoded, usageModelKey } = targetResponse.value;
  const count = isJsonObject(decoded) ? options.extractCount(decoded) : undefined;
  if (typeof count !== 'number') {
    return err(jsonUpstreamError('http', 502, {
      error: {
        message: 'Invalid upstream token counting response.',
        type: 'api_error',
      },
    }));
  }

  return upstreamOk(head, options.encodeCount(count), usageModelKey);
};
