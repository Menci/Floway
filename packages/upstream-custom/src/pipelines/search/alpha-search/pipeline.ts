import { TEXT_RESULT_BODY_BYTES, keepBytes } from '../../common/lib/http.ts';
import { createDialJsonResultStage } from '../../common/stages/dial-json-result.ts';
import { createFilterIngressHeadersStage } from '../../common/stages/filter-ingress-headers.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import {
  httpTerminal,
  upstreamFactsFor,
  type UpstreamModelSnapshot,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamPipeline,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const { compose } = upstreamFactsFor<'alphaSearch'>();

export const alphaSearch: UpstreamPipeline<'alphaSearch'> = compose('custom.alphaSearch', {
  entry: {
    'http.headers': required<HttpHeaders>(),
    upstream: required<UpstreamSnapshot>(),
    model: required<UpstreamModelSnapshot>(),
    payload: required<UpstreamPayload<'alphaSearch'>>(),
  },
  exit: {
    http: required<HttpResponseFact | null>(),
    outcome: required<UpstreamOutcome<'alphaSearch'>>(),
  },
  stages: [
    createFilterIngressHeadersStage<'alphaSearch'>('bearer'),
    createDialJsonResultStage({
      operation: 'alphaSearch',
      pathKey: '/alpha/search',
      auth: 'bearer',
      decodeResult: keepBytes,
      maxResultBodyBytes: TEXT_RESULT_BODY_BYTES,
      toOutcome: outcome => outcome,
    }),
  ],
  ending: httpTerminal,
});
