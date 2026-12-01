import { isOpenAIChatCompletionsOutputEvent } from './lib/usage.ts';
import { computeOpenAIChatCompletionsUsageStage } from './stages/compute-usage.ts';
import { shapeOpenAIChatCompletionsStage } from './stages/shape.ts';
import type { ModelCandidate } from '../../../models/resolution.ts';
import {
  gatewayOperationFacts,
  type GatewayAuth,
  type UsageEntry,
} from '../../common/facts.ts';
import type { GatewayServices } from '../../common/services.ts';
import { createMeasurePerformanceStage } from '../../common/stages/measure-performance.ts';
import {
  createProviderDispatchStage,
  providerTargetsForOperation,
} from '../../common/stages/provider-dispatch.ts';
import { recordUsageStage } from '../../common/stages/record-usage.ts';
import { createOpenAIChatCompletionsCompletenessValidator } from '../common/lib/stream-completeness.ts';
import { normalizeOpenAIChatCompletionsUsageStage } from '../common/stages/normalize-usage.ts';
import { createStreamCompletenessStage } from '../common/stages/stream-completeness.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { required, type Deferred, type Pipeline } from '@floway-dev/pipeline';
import { finiteJsonNumberValue } from '@floway-dev/protocols/common';
import type {
  UpstreamKind,
  UpstreamOutcome,
  UpstreamPayload,
  UpstreamPlugin,
} from '@floway-dev/upstream';

export interface OpenAIChatCompletionsEgressEntry {
  readonly 'http.headers': HttpHeaders;
  readonly auth: GatewayAuth;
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

const expectedChoicesFromPayload = (payload: UpstreamPayload<'openaiChatCompletions'>): number => {
  const parsed = finiteJsonNumberValue(payload.n);
  return parsed !== undefined && Number.isInteger(parsed) && parsed > 0 ? parsed : 1;
};

export const createOpenAIChatCompletionsEgressPipeline = (
  plugins: Readonly<Partial<Record<UpstreamKind, UpstreamPlugin>>>,
): OpenAIChatCompletionsEgressPipeline =>
  gatewayOperationFacts<'openaiChatCompletions'>().compose('chat:openai-chat-completions:egress', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      auth: required<GatewayAuth>(),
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
      computeOpenAIChatCompletionsUsageStage,
      createStreamCompletenessStage<'openaiChatCompletions'>({
        name: 'stream-completeness:openai-chat-completions',
        createValidator: payload => createOpenAIChatCompletionsCompletenessValidator(
          expectedChoicesFromPayload(payload),
        ),
      }),
      normalizeOpenAIChatCompletionsUsageStage,
      shapeOpenAIChatCompletionsStage,
    ],
    ending: createProviderDispatchStage<'openaiChatCompletions'>({
      name: 'provider-dispatch:openai-chat-completions',
    }),
    targets: providerTargetsForOperation(plugins, 'openaiChatCompletions'),
  });
