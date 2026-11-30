import { dialAnthropicMessagesCountTokens } from './stages/dial.ts';
import { kimiCodeFactsFor } from '../../common/facts.ts';
import { keepAnthropicBetaHeader } from '../../common/lib/request.ts';
import { kimiCodeAuthStage } from '../../common/stages/auth.ts';
import { createStripHeadersStage } from '../../common/stages/strip-headers.ts';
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

const { compose } = kimiCodeFactsFor<'anthropicMessagesCountTokens'>();

export const anthropicMessagesCountTokensPipeline: UpstreamPipeline<'anthropicMessagesCountTokens', UpstreamServices> = compose('kimi-code.anthropicMessagesCountTokens', {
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
  stages: [
    createStripHeadersStage('kimi-code.anthropicMessagesCountTokens.strip-headers', keepAnthropicBetaHeader),
    dialAnthropicMessagesCountTokens,
    kimiCodeAuthStage,
  ],
  ending: httpTerminal,
});
