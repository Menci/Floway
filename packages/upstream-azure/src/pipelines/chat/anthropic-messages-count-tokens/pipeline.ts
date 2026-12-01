import { dialAzureAnthropicMessagesCountTokens } from './stages/dial.ts';
import { filterAzureAnthropicHeaders } from '../common/stages/filter-anthropic-headers.ts';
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

const { compose } = upstreamFactsFor<'anthropicMessagesCountTokens'>();

export const azureAnthropicMessagesCountTokensPipeline: UpstreamPipeline<'anthropicMessagesCountTokens'> = compose(
  'azure.anthropicMessagesCountTokens',
  {
    entry: {
      'http.headers': required<HttpHeaders>(),
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModelSnapshot>(),
      payload: required<UpstreamPayload<'anthropicMessagesCountTokens'>>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'anthropicMessagesCountTokens'>>(),
    },
    stages: [filterAzureAnthropicHeaders, dialAzureAnthropicMessagesCountTokens],
    ending: httpTerminal,
  },
);
