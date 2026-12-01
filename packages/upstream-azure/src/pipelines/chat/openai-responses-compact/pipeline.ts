import { dialAzureOpenAIResponsesCompact } from './stages/dial.ts';
import { fillAzureOpenAIResponsesCompactNamespaceDescriptions } from './stages/fill-namespace-descriptions.ts';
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

const { compose } = upstreamFactsFor<'openaiResponsesCompact'>();

export const azureOpenAIResponsesCompactPipeline: UpstreamPipeline<'openaiResponsesCompact'> = compose(
  'azure.openaiResponsesCompact',
  {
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
      stripAzureHeaders,
      fillAzureOpenAIResponsesCompactNamespaceDescriptions,
      dialAzureOpenAIResponsesCompact,
    ],
    ending: httpTerminal,
  },
);
