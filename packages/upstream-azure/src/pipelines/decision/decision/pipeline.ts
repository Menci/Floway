import { dialAzureDecision } from './stages/dial.ts';
import { stripAzureHeaders } from '../../common/stages/strip-headers.ts';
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

const { compose } = upstreamFactsFor<'decision'>();

export const azureDecisionPipeline: UpstreamPipeline<'decision'> = compose('azure.decision', {
  entry: {
    'http.headers': required<HttpHeaders>(),
    upstream: required<UpstreamSnapshot>(),
    model: required<UpstreamModelSnapshot>(),
    payload: required<UpstreamPayload<'decision'>>(),
  },
  exit: {
    http: required<HttpResponseFact | null>(),
    outcome: required<UpstreamOutcome<'decision'>>(),
  },
  stages: [stripAzureHeaders, dialAzureDecision],
  ending: httpTerminal,
});
