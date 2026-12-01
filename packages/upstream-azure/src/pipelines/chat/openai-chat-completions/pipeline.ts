import { dialAzureOpenAIChatCompletions } from './stages/dial.ts';
import { normalizeAzureOpenAIChatCompletionsVendors } from './stages/normalize-vendors.ts';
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

const { compose } = upstreamFactsFor<'openaiChatCompletions'>();

export const azureOpenAIChatCompletionsPipeline: UpstreamPipeline<'openaiChatCompletions'> = compose('azure.openaiChatCompletions', {
  entry: {
    'http.headers': required<HttpHeaders>(),
    upstream: required<UpstreamSnapshot>(),
    model: required<UpstreamModelSnapshot>(),
    payload: required<UpstreamPayload<'openaiChatCompletions'>>(),
  },
  exit: {
    http: required<HttpResponseFact | null>(),
    outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
  },
  stages: [stripAzureHeaders, normalizeAzureOpenAIChatCompletionsVendors, dialAzureOpenAIChatCompletions],
  ending: httpTerminal,
});
