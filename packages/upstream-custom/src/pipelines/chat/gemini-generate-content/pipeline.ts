import { geminiGenerateContentDial } from './stages/dial.ts';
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

const { compose } = upstreamFactsFor<'geminiGenerateContent'>();

export const geminiGenerateContent: UpstreamPipeline<'geminiGenerateContent'> = compose('custom.geminiGenerateContent', {
  entry: {
    'http.headers': required<HttpHeaders>(),
    upstream: required<UpstreamSnapshot>(),
    model: required<UpstreamModelSnapshot>(),
    payload: required<UpstreamPayload<'geminiGenerateContent'>>(),
  },
  exit: {
    http: required<HttpResponseFact | null>(),
    outcome: required<UpstreamOutcome<'geminiGenerateContent'>>(),
  },
  stages: [
    createFilterIngressHeadersStage<'geminiGenerateContent'>('x-goog-api-key'),
    geminiGenerateContentDial,
  ],
  ending: httpTerminal,
});
