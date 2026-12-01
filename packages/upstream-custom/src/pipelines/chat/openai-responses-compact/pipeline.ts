import { TEXT_RESULT_BODY_BYTES, decodeJsonWithRawNumbers } from '../../common/lib/http.ts';
import { createDialJsonResultStage } from '../../common/stages/dial-json-result.ts';
import { createFilterIngressHeadersStage } from '../../common/stages/filter-ingress-headers.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import { decodeOpenAIResponsesCompactionResult, toCompactPayloadShape } from '@floway-dev/protocols/openai-responses';
import {
  httpTerminal,
  upstreamFactsFor,
  type UpstreamModelSnapshot,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamPipeline,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const { compose } = upstreamFactsFor<'openaiResponsesCompact'>();

export const openaiResponsesCompact: UpstreamPipeline<'openaiResponsesCompact'> = compose('custom.openaiResponsesCompact', {
  entry: {
    'http.headers': required<HttpHeaders>(),
    upstream: required<UpstreamSnapshot>(),
    model: required<UpstreamModelSnapshot>(),
    payload: required<UpstreamPayload<'openaiResponsesCompact'>>(),
  },
  exit: {
    http: required<HttpResponseFact | null>(),
    outcome: required<UpstreamOutcome<'openaiResponsesCompact'>>(),
  },
  stages: [
    createFilterIngressHeadersStage<'openaiResponsesCompact'>('bearer'),
    createDialJsonResultStage({
      operation: 'openaiResponsesCompact',
      pathKey: '/responses',
      pathSuffix: '/compact',
      auth: 'bearer',
      shapePayload: toCompactPayloadShape,
      decodeResult: decodeJsonWithRawNumbers(decodeOpenAIResponsesCompactionResult),
      maxResultBodyBytes: TEXT_RESULT_BODY_BYTES,
      toOutcome: outcome => outcome,
    }),
  ],
  ending: httpTerminal,
});
