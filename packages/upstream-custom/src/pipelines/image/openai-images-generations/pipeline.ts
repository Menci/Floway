import { IMAGE_RESULT_BODY_BYTES, decodeJsonObject } from '../../common/lib/http.ts';
import { createDialJsonHybridStage } from '../../common/stages/dial-json-hybrid.ts';
import { createFilterIngressHeadersStage } from '../../common/stages/filter-ingress-headers.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import { decodeOpenAIImagesGenerationsStream } from '@floway-dev/protocols/openai-images';
import {
  httpTerminal,
  upstreamFactsFor,
  type UpstreamModelSnapshot,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamPipeline,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const { compose } = upstreamFactsFor<'openaiImagesGenerations'>();

export const openaiImagesGenerations: UpstreamPipeline<'openaiImagesGenerations'> = compose('custom.openaiImagesGenerations', {
  entry: {
    'http.headers': required<HttpHeaders>(),
    upstream: required<UpstreamSnapshot>(),
    model: required<UpstreamModelSnapshot>(),
    payload: required<UpstreamPayload<'openaiImagesGenerations'>>(),
  },
  exit: {
    http: required<HttpResponseFact | null>(),
    outcome: required<UpstreamOutcome<'openaiImagesGenerations'>>(),
  },
  stages: [
    createFilterIngressHeadersStage<'openaiImagesGenerations'>('bearer'),
    createDialJsonHybridStage({
      operation: 'openaiImagesGenerations',
      pathKey: '/images/generations',
      auth: 'bearer',
      wantsStream: payload => payload.stream === true,
      decodeStream: decodeOpenAIImagesGenerationsStream,
      decodeResult: decodeJsonObject,
      maxResultBodyBytes: IMAGE_RESULT_BODY_BYTES,
      toOutcome: outcome => outcome,
    }),
  ],
  ending: httpTerminal,
});
