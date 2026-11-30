import { dialAzureOpenAIEmbeddings } from './stages/dial.ts';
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

const { compose } = upstreamFactsFor<'openaiEmbeddings'>();

export const azureOpenAIEmbeddingsPipeline: UpstreamPipeline<'openaiEmbeddings'> = compose('azure.openaiEmbeddings', {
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
  stages: [stripAzureHeaders, dialAzureOpenAIEmbeddings],
  ending: httpTerminal,
});
