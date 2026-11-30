import { openaiImagesEditsDial } from './stages/dial.ts';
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

const { compose } = upstreamFactsFor<'openaiImagesEdits'>();

export const openaiImagesEdits: UpstreamPipeline<'openaiImagesEdits'> = compose('custom.openaiImagesEdits', {
  entry: {
    'http.headers': required<HttpHeaders>(),
    upstream: required<UpstreamSnapshot>(),
    model: required<UpstreamModelSnapshot>(),
    payload: required<UpstreamPayload<'openaiImagesEdits'>>(),
  },
  exit: {
    http: required<HttpResponseFact | null>(),
    outcome: required<UpstreamOutcome<'openaiImagesEdits'>>(),
  },
  stages: [
    createFilterIngressHeadersStage<'openaiImagesEdits'>('bearer'),
    openaiImagesEditsDial,
  ],
  ending: httpTerminal,
});
