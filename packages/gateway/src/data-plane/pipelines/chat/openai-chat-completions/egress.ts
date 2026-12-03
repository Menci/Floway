import {
  billableUsageFromOpenAIChatCompletionsEvent,
  isOpenAIChatCompletionsOutputEvent,
} from './lib/usage.ts';
import { shapeOpenAIChatCompletionsStage } from './stages/shape.ts';
import type { ModelCandidate } from '../../../models/resolution.ts';
import {
  gatewayOperationFacts,
  type UsageEntry,
} from '../../common/facts.ts';
import { normalizeOpenAIChatCompletionsUsageEvent } from '../../common/lib/usage-normalization.ts';
import type { GatewayServices } from '../../common/services.ts';
import { createComputeUsageStage } from '../../common/stages/compute-usage.ts';
import {
  createDispatchUpstreamStage,
  providerTargetsForOperation,
} from '../../common/stages/dispatch-upstream.ts';
import { createMeasurePerformanceStage } from '../../common/stages/measure-performance.ts';
import { recordUsageStage } from '../../common/stages/record-usage.ts';
import { createNormalizeOpenAIUsageStage } from '../common/stages/normalize-usage.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { required, type Deferred, type Pipeline } from '@floway-dev/pipeline';
import type {
  UpstreamKind,
  UpstreamOutcome,
  UpstreamPayload,
  UpstreamPlugin,
} from '@floway-dev/upstream';

export interface OpenAIChatCompletionsEgressEntry {
  readonly 'http.headers': HttpHeaders;
  readonly candidate: ModelCandidate;
  readonly payload: UpstreamPayload<'openaiChatCompletions'>;
}

export interface OpenAIChatCompletionsEgressExit {
  readonly http: HttpResponseFact | null;
  readonly outcome: UpstreamOutcome<'openaiChatCompletions'>;
  readonly usage: Deferred<readonly UsageEntry[]>;
}

export type OpenAIChatCompletionsEgressPipeline = Pipeline<
  OpenAIChatCompletionsEgressEntry,
  OpenAIChatCompletionsEgressExit,
  GatewayServices,
  keyof OpenAIChatCompletionsEgressEntry,
  keyof OpenAIChatCompletionsEgressExit
>;

export const createOpenAIChatCompletionsEgressPipeline = (
  plugins: ReadonlyMap<UpstreamKind, UpstreamPlugin>,
): OpenAIChatCompletionsEgressPipeline =>
  gatewayOperationFacts<'openaiChatCompletions'>().compose('chat:openai-chat-completions:egress', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      candidate: required<ModelCandidate>(),
      payload: required<UpstreamPayload<'openaiChatCompletions'>>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
      usage: required<Deferred<readonly UsageEntry[]>>(),
    },
    stages: [
      recordUsageStage,
      createMeasurePerformanceStage<'openaiChatCompletions'>({
        operation: 'chat',
        isFirstOutputToken: isOpenAIChatCompletionsOutputEvent,
      }),
      createComputeUsageStage<'openaiChatCompletions'>({
        name: 'compute-usage:openai-chat-completions',
        createStreamReader: context => event => {
          const billableUsage = billableUsageFromOpenAIChatCompletionsEvent(event, context.warn);
          return billableUsage === null ? null : { billableUsage };
        },
      }),
      createNormalizeOpenAIUsageStage<'openaiChatCompletions'>({
        name: 'normalize-usage:openai-chat-completions',
        normalizeStreamItem: normalizeOpenAIChatCompletionsUsageEvent,
      }),
      shapeOpenAIChatCompletionsStage,
    ],
    ending: createDispatchUpstreamStage<'openaiChatCompletions'>({
      name: 'dispatch-upstream:openai-chat-completions',
    }),
    targets: providerTargetsForOperation(plugins, 'openaiChatCompletions'),
  });
