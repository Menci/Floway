import { TEXT_RESULT_BODY_BYTES, decodeJsonWithRawNumbers } from '../../common/lib/http.ts';
import { createDialJsonHybridStage } from '../../common/stages/dial-json-hybrid.ts';
import { createFilterIngressHeadersStage } from '../../common/stages/filter-ingress-headers.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import { decodeOpenAICompletionsResult, decodeOpenAICompletionsStream } from '@floway-dev/protocols/openai-completions';
import {
  httpTerminal,
  upstreamFactsFor,
  type UpstreamModelSnapshot,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamPipeline,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const { compose } = upstreamFactsFor<'openaiCompletions'>();

export const openaiCompletions: UpstreamPipeline<'openaiCompletions'> = compose('custom.openaiCompletions', {
  entry: {
    'http.headers': required<HttpHeaders>(),
    upstream: required<UpstreamSnapshot>(),
    model: required<UpstreamModelSnapshot>(),
    payload: required<UpstreamPayload<'openaiCompletions'>>(),
  },
  exit: {
    http: required<HttpResponseFact | null>(),
    outcome: required<UpstreamOutcome<'openaiCompletions'>>(),
  },
  stages: [
    createFilterIngressHeadersStage<'openaiCompletions'>('bearer'),
    createDialJsonHybridStage({
      operation: 'openaiCompletions',
      pathKey: '/completions',
      auth: 'bearer',
      wantsStream: payload => payload.stream === true,
      decodeStream: decodeOpenAICompletionsStream,
      decodeResult: decodeJsonWithRawNumbers(decodeOpenAICompletionsResult),
      maxResultBodyBytes: TEXT_RESULT_BODY_BYTES,
      toOutcome: outcome => outcome,
    }),
  ],
  ending: httpTerminal,
});
