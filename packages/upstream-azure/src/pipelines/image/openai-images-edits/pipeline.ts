import { dialAzureOpenAIImagesEdits } from './stages/dial.ts';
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

const { compose } = upstreamFactsFor<'openaiImagesEdits'>();

export const azureOpenAIImagesEditsPipeline: UpstreamPipeline<'openaiImagesEdits'> = compose('azure.openaiImagesEdits', {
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
  stages: [stripAzureHeaders, dialAzureOpenAIImagesEdits],
  ending: httpTerminal,
});
