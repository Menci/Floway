import {
  COUNT_RESULT_BODY_BYTES,
  decodeJsonWithRawNumbers,
  nullableCountResult,
} from '../../common/lib/http.ts';
import { createDialJsonResultStage } from '../../common/stages/dial-json-result.ts';
import { createFilterIngressHeadersStage } from '../../common/stages/filter-ingress-headers.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import { decodeAnthropicMessagesCountTokensResult } from '@floway-dev/protocols/anthropic-messages';
import { isJsonObject } from '@floway-dev/protocols/common';
import {
  httpTerminal,
  upstreamFactsFor,
  type UpstreamModelSnapshot,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamPipeline,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const { compose } = upstreamFactsFor<'anthropicMessagesCountTokens'>();

const decodeCustomAnthropicCount = (value: unknown) => {
  if (isJsonObject(value) && !Object.hasOwn(value, 'input_tokens') && Object.hasOwn(value, 'total_tokens')) {
    const { total_tokens: totalTokens, ...rest } = value;
    return decodeAnthropicMessagesCountTokensResult({ ...rest, input_tokens: totalTokens });
  }
  return decodeAnthropicMessagesCountTokensResult(value);
};

export const anthropicMessagesCountTokens: UpstreamPipeline<'anthropicMessagesCountTokens'> = compose(
  'custom.anthropicMessagesCountTokens',
  {
    entry: {
      'http.headers': required<HttpHeaders>(),
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModelSnapshot>(),
      payload: required<UpstreamPayload<'anthropicMessagesCountTokens'>>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'anthropicMessagesCountTokens'>>(),
    },
    stages: [
      createFilterIngressHeadersStage<'anthropicMessagesCountTokens'>('x-api-key'),
      createDialJsonResultStage({
        operation: 'anthropicMessagesCountTokens',
        pathKey: '/messages',
        pathSuffix: '/count_tokens',
        auth: 'x-api-key',
        decodeResult: nullableCountResult(decodeJsonWithRawNumbers(decodeCustomAnthropicCount)),
        maxResultBodyBytes: COUNT_RESULT_BODY_BYTES,
        toOutcome: outcome => outcome,
      }),
    ],
    ending: httpTerminal,
  },
);
