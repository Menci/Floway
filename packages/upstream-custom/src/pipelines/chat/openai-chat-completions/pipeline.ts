import { openaiChatCompletionsSpace } from './lib/facts.ts';
import { openaiChatCompletionsDial } from './stages/dial.ts';
import { normalizeDeepSeek } from './stages/normalize-deepseek.ts';
import { normalizeKimi } from './stages/normalize-kimi.ts';
import { normalizeMistral } from './stages/normalize-mistral.ts';
import { normalizeQwen } from './stages/normalize-qwen.ts';
import { createFilterIngressHeadersStage } from '../../common/stages/filter-ingress-headers.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import {
  httpTerminal,
  type UpstreamModelSnapshot,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamPipeline,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

export const openaiChatCompletions: UpstreamPipeline<'openaiChatCompletions'> = openaiChatCompletionsSpace.compose(
  'custom.openaiChatCompletions',
  {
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
    stages: [
      createFilterIngressHeadersStage<'openaiChatCompletions'>('bearer'),
      normalizeDeepSeek,
      normalizeQwen,
      normalizeKimi,
      normalizeMistral,
      openaiChatCompletionsDial,
    ],
    ending: httpTerminal,
  },
);
