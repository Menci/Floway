import { createDialJsonStreamStage } from '../../common/stages/dial-json-stream.ts';
import { createFilterIngressHeadersStage } from '../../common/stages/filter-ingress-headers.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import { decodeAnthropicMessagesStream } from '@floway-dev/protocols/anthropic-messages';
import {
  httpTerminal,
  upstreamFactsFor,
  type UpstreamModelSnapshot,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamPipeline,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const { compose } = upstreamFactsFor<'anthropicMessages'>();

export const anthropicMessages: UpstreamPipeline<'anthropicMessages'> = compose('custom.anthropicMessages', {
  entry: {
    'http.headers': required<HttpHeaders>(),
    upstream: required<UpstreamSnapshot>(),
    model: required<UpstreamModelSnapshot>(),
    payload: required<UpstreamPayload<'anthropicMessages'>>(),
  },
  exit: {
    http: required<HttpResponseFact | null>(),
    outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
  },
  stages: [
    createFilterIngressHeadersStage<'anthropicMessages'>('x-api-key'),
    createDialJsonStreamStage({
      operation: 'anthropicMessages',
      pathKey: '/messages',
      auth: 'x-api-key',
      decodeStream: decodeAnthropicMessagesStream,
      toOutcome: outcome => outcome,
    }),
  ],
  ending: httpTerminal,
});
