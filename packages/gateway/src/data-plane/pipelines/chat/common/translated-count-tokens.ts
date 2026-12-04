import type { DumpAccumulator } from '../../../../dump/accumulator.ts';
import {
  filterResponseHeaders,
  protocolErrorHeaders,
  protocolErrorStatus,
} from '../../common/errors.ts';
import { headersToPlainEntries, setHeader } from '@floway-dev/pipeline';
import { isJsonObject, type JsonObject } from '@floway-dev/protocols/common';
import type { TranslateTrip } from '@floway-dev/translate';
import {
  encodeJsonBody,
  headersFromWebHeaders,
  jsonProtocolError,
  type HttpResponseFact,
  type UpstreamOutcome,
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
  targetAnswer: {
    readonly http: HttpResponseFact | null;
    readonly outcome: UpstreamOutcome<TargetOp>;
  },
  options: ReshapeTranslatedCountTokensOptions,
): {
  readonly http: HttpResponseFact | null;
  readonly outcome: UpstreamOutcome<SourceOp>;
} => {
  if (targetAnswer.outcome.kind === 'error') {
    const upstreamError = targetAnswer.outcome.error;
    const status = protocolErrorStatus(upstreamError, targetAnswer.http);
    const rawHeaders = protocolErrorHeaders(upstreamError, targetAnswer.http);
    const wireLines = headersToPlainEntries(rawHeaders);

    if (upstreamError.source === 'upstream') {
      options.dump?.upstreamApiError({
        status,
        headers: wireLines,
        body: upstreamError.body,
      });
    }

    const bodyBytes = upstreamError.body ?? new Uint8Array(0);
    const translated = options.translateError(status, new Headers(wireLines), bodyBytes);
    if (translated !== undefined) {
      const headers = setHeader(
        filterResponseHeaders(headersFromWebHeaders(translated.headers), { stripContentType: true }),
        'content-type',
        'application/json',
      );
      return {
        http: targetAnswer.http,
        outcome: {
          kind: 'error',
          error: {
            source: upstreamError.source,
            status: translated.status,
            headers,
            body: encodeJsonBody(translated.body),
          },
        } as UpstreamOutcome<SourceOp>,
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
        http: targetAnswer.http,
        outcome: {
          kind: 'error',
          error: {
            source: upstreamError.source,
            status,
            headers,
            body: encodeJsonBody(options.fallbackErrorBody(status, text)),
          },
        } as UpstreamOutcome<SourceOp>,
      };
    }

    return {
      http: targetAnswer.http,
      outcome: {
        kind: 'error',
        error: upstreamError,
      } as UpstreamOutcome<SourceOp>,
    };
  }

  if (targetAnswer.outcome.kind !== 'result') {
    throw new Error('Invariant broken: count_tokens target returned unexpected stream outcome');
  }

  const decoded = targetAnswer.outcome.value;
  const count = isJsonObject(decoded) ? options.extractCount(decoded) : undefined;
  if (typeof count !== 'number') {
    return {
      http: targetAnswer.http,
      outcome: {
        kind: 'error',
        error: jsonProtocolError(
          502,
          {
            error: {
              message: 'Invalid upstream token counting response.',
              type: 'api_error',
            },
          },
          'upstream',
        ),
      } as UpstreamOutcome<SourceOp>,
    };
  }

  return {
    http: targetAnswer.http,
    outcome: {
      kind: 'result',
      value: options.encodeCount(count),
    } as UpstreamOutcome<SourceOp>,
  };
};
