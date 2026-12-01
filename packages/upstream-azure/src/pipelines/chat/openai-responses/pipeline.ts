import { dialAzureOpenAIResponses } from './stages/dial.ts';
import { fillAzureOpenAIResponsesNamespaceDescriptions } from './stages/fill-namespace-descriptions.ts';
import { normalizeAzureOpenAIResponsesVendors } from './stages/normalize-vendors.ts';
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

const { compose } = upstreamFactsFor<'openaiResponses'>();

export const azureOpenAIResponsesPipeline: UpstreamPipeline<'openaiResponses'> = compose('azure.openaiResponses', {
  entry: {
    'http.headers': required<HttpHeaders>(),
    upstream: required<UpstreamSnapshot>(),
    model: required<UpstreamModelSnapshot>(),
    payload: required<UpstreamPayload<'openaiResponses'>>(),
  },
  exit: {
    http: required<HttpResponseFact | null>(),
    outcome: required<UpstreamOutcome<'openaiResponses'>>(),
  },
  stages: [
    stripAzureHeaders,
    fillAzureOpenAIResponsesNamespaceDescriptions,
    normalizeAzureOpenAIResponsesVendors,
    dialAzureOpenAIResponses,
  ],
  ending: httpTerminal,
});
