import { geminiGenerateContentCountTokensDial } from './stages/dial.ts';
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

const { compose } = upstreamFactsFor<'geminiGenerateContentCountTokens'>();

export const geminiGenerateContentCountTokens: UpstreamPipeline<'geminiGenerateContentCountTokens'> = compose(
  'custom.geminiGenerateContentCountTokens',
  {
    entry: {
      'http.headers': required<HttpHeaders>(),
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModelSnapshot>(),
      payload: required<UpstreamPayload<'geminiGenerateContentCountTokens'>>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'geminiGenerateContentCountTokens'>>(),
    },
    stages: [
      createFilterIngressHeadersStage<'geminiGenerateContentCountTokens'>('x-goog-api-key'),
      geminiGenerateContentCountTokensDial,
    ],
    ending: httpTerminal,
  },
);
