import { openAIImagesEditsDial } from './stages/dial.ts';
import type { ChatGPTService } from '../../../service.ts';
import { chatgptFactsFor } from '../../common/facts.ts';
import { createAuthorizeAndRetryStage } from '../../common/stages/authorize-and-retry.ts';
import { createAuthorizeStage } from '../../common/stages/authorize.ts';
import { stripHeaders } from '../../common/stages/strip-headers.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import {
  httpTerminal,
  type UpstreamModelSnapshot,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamPipeline,
  type UpstreamServices,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const { compose } = chatgptFactsFor<'openaiImagesEdits'>();

export const createOpenAIImagesEditsPipeline = (
  service: ChatGPTService,
): UpstreamPipeline<'openaiImagesEdits', UpstreamServices> => compose('chatgpt.openaiImagesEdits', {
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
  stages: [
    stripHeaders,
    createAuthorizeStage<'openaiImagesEdits'>(service, { images: true }),
    openAIImagesEditsDial,
    createAuthorizeAndRetryStage(service, { images: true }),
  ],
  ending: httpTerminal,
});
