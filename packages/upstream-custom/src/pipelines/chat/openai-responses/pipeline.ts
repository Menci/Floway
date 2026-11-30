import { normalizeDeepSeek } from './stages/normalize-deepseek.ts';
import { normalizeQwen } from './stages/normalize-qwen.ts';
import { createDialJsonStreamStage } from '../../common/stages/dial-json-stream.ts';
import { createFilterIngressHeadersStage } from '../../common/stages/filter-ingress-headers.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import { decodeOpenAIResponsesStream } from '@floway-dev/protocols/openai-responses';
import {
  httpTerminal,
  upstreamFactsFor,
  type UpstreamModelSnapshot,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamPipeline,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const { compose } = upstreamFactsFor<'openaiResponses'>();

export const openaiResponses: UpstreamPipeline<'openaiResponses'> = compose('custom.openaiResponses', {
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
    createFilterIngressHeadersStage<'openaiResponses'>('bearer'),
    normalizeDeepSeek,
    normalizeQwen,
    createDialJsonStreamStage({
      operation: 'openaiResponses',
      pathKey: '/responses',
      auth: 'bearer',
      decodeStream: decodeOpenAIResponsesStream,
      toOutcome: outcome => outcome,
    }),
  ],
  ending: httpTerminal,
});
