import { EMBEDDINGS_RESULT_BODY_BYTES, decodeJsonObject } from '../../common/lib/http.ts';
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

const { compose } = upstreamFactsFor<'openaiEmbeddings'>();

export const openaiEmbeddings: UpstreamPipeline<'openaiEmbeddings'> = compose('custom.openaiEmbeddings', {
  entry: {
    'http.headers': required<HttpHeaders>(),
    upstream: required<UpstreamSnapshot>(),
    model: required<UpstreamModelSnapshot>(),
    payload: required<UpstreamPayload<'openaiEmbeddings'>>(),
  },
  exit: {
    http: required<HttpResponseFact | null>(),
    outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
  },
  stages: [
    createFilterIngressHeadersStage<'openaiEmbeddings'>('bearer'),
    createDialJsonResultStage({
      operation: 'openaiEmbeddings',
      pathKey: '/embeddings',
      auth: 'bearer',
      decodeResult: decodeJsonObject,
      maxResultBodyBytes: EMBEDDINGS_RESULT_BODY_BYTES,
      toOutcome: outcome => outcome,
    }),
  ],
  ending: httpTerminal,
});
