import { computeOpenAICompletionsUsageStage } from './stages/compute-usage.ts';
import { shapeOpenAICompletionsStage } from './stages/shape.ts';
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
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { required, type Deferred, type Pipeline } from '@floway-dev/pipeline';
import type {
  UpstreamKind,
  UpstreamOutcome,
  UpstreamPayload,
  UpstreamPlugin,
} from '@floway-dev/upstream';

export interface OpenAICompletionsEgressEntry {
  readonly 'http.headers': HttpHeaders;
  readonly auth: GatewayAuth;
  readonly candidate: ModelCandidate;
  readonly payload: UpstreamPayload<'openaiCompletions'>;
}

export interface OpenAICompletionsEgressExit {
  readonly http: HttpResponseFact | null;
  readonly outcome: UpstreamOutcome<'openaiCompletions'>;
  readonly usage: Deferred<readonly UsageEntry[]>;
}

export type OpenAICompletionsEgressPipeline = Pipeline<
  OpenAICompletionsEgressEntry,
  OpenAICompletionsEgressExit,
  GatewayServices,
  keyof OpenAICompletionsEgressEntry,
  keyof OpenAICompletionsEgressExit
>;

export const createOpenAICompletionsEgressPipeline = (
  plugins: Readonly<Partial<Record<UpstreamKind, UpstreamPlugin>>>,
): OpenAICompletionsEgressPipeline =>
  gatewayOperationFacts<'openaiCompletions'>().compose('chat:openai-completions:egress', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      auth: required<GatewayAuth>(),
      candidate: required<ModelCandidate>(),
      payload: required<UpstreamPayload<'openaiCompletions'>>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiCompletions'>>(),
      usage: required<Deferred<readonly UsageEntry[]>>(),
    },
    stages: [
      recordUsageStage,
      createMeasurePerformanceStage<'openaiCompletions'>({
        operation: 'text_completion',
      }),
      computeOpenAICompletionsUsageStage,
      shapeOpenAICompletionsStage,
    ],
    ending: createProviderDispatchStage<'openaiCompletions'>({
      name: 'provider-dispatch:openai-completions',
    }),
    targets: providerTargetsForOperation(plugins, 'openaiCompletions'),
  });
