import type { UpstreamTranslationMeta } from '../space.ts';
import { protocolError } from './errors.ts';
import { serializeBufferedHttpResponseBody } from './http-response.ts';
import type { DumpTargetApi } from '@floway-dev/gateway-contracts';
import {
  err,
  headersToPlainEntries,
  type Err,
} from '@floway-dev/pipeline';
import { encodeJsonBody } from '@floway-dev/protocols/common';
import type { TranslateTrip } from '@floway-dev/translate';
import {
  formatBufferedBodySnippet,
  rawError,
  type OperationError,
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
