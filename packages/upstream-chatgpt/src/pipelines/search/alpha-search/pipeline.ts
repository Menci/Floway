import { alphaSearchDial } from './stages/dial.ts';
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

const { compose } = chatgptFactsFor<'alphaSearch'>();

export const createAlphaSearchPipeline = (
  service: ChatGPTService,
): UpstreamPipeline<'alphaSearch', UpstreamServices> => compose('chatgpt.alphaSearch', {
  entry: {
    'http.headers': required<HttpHeaders>(),
    upstream: required<UpstreamSnapshot>(),
    model: required<UpstreamModelSnapshot>(),
    payload: required<UpstreamPayload<'alphaSearch'>>(),
  },
  exit: {
    http: required<HttpResponseFact | null>(),
    outcome: required<UpstreamOutcome<'alphaSearch'>>(),
  },
  stages: [
    stripHeaders,
    createAuthorizeStage<'alphaSearch'>(service),
    alphaSearchDial,
    createAuthorizeAndRetryStage(service),
  ],
  ending: httpTerminal,
});
