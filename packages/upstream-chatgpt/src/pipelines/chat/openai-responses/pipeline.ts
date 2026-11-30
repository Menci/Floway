import { openAIResponsesFacts } from './lib/facts.ts';
import { openAIResponsesDial } from './stages/dial.ts';
import { openAIResponsesHttp } from './stages/http.ts';
import type { ChatGPTService } from '../../../service.ts';
import { createAuthorizeAndRetryStage } from '../../common/stages/authorize-and-retry.ts';
import { createAuthorizeStage } from '../../common/stages/authorize.ts';
import { stripHeaders } from '../../common/stages/strip-headers.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type {
  UpstreamModelSnapshot,
  UpstreamOutcome,
  UpstreamPayload,
  UpstreamPipeline,
  UpstreamServices,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

const { compose } = openAIResponsesFacts;

export const createOpenAIResponsesPipeline = (
  service: ChatGPTService,
): UpstreamPipeline<'openaiResponses', UpstreamServices> => compose('chatgpt.openaiResponses', {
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
    stripHeaders,
    createAuthorizeStage<'openaiResponses'>(service),
    openAIResponsesDial,
    createAuthorizeAndRetryStage(service),
  ],
  ending: openAIResponsesHttp,
});
