import { parseResponsesStage } from './stages/parse-responses.ts';
import { prepareResponsesStage } from './stages/prepare-responses.ts';
import { chatgptOperationFacts } from '../../common/facts.ts';
import { CHATGPT_INBOUND_HEADER_ALLOWLIST } from '../../common/lib/headers.ts';
import { createAuthorizeAndRetryStage } from '../../common/stages/authorize-and-retry.ts';
import { createObserveQuotaStage } from '../../common/stages/observe-quota.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import {
  createHeaderFilterStage,
  httpTerminal,
  upstreamEntrySlots,
  type UpstreamOutcome,
  type UpstreamPipeline,
} from '@floway-dev/upstream';

export const chatgptOpenAIResponsesPipeline: UpstreamPipeline<'openaiResponses'> = chatgptOperationFacts<'openaiResponses'>().compose(
  'chatgpt:openai-responses',
  {
    entry: upstreamEntrySlots<'openaiResponses'>(),
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiResponses'>>(),
    },
    stages: [
      createHeaderFilterStage(CHATGPT_INBOUND_HEADER_ALLOWLIST, 'chatgpt:openai-responses:header-filter'),
      prepareResponsesStage,
      createAuthorizeAndRetryStage<'openaiResponses'>({ name: 'chatgpt:openai-responses:authorize-and-retry' }),
      createObserveQuotaStage<'openaiResponses'>({
        name: 'chatgpt:openai-responses:observe-quota',
        quotaPolicy: 'always',
      }),
      parseResponsesStage,
    ],
    ending: httpTerminal,
  },
);
