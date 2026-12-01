import type { ModelCandidate } from '../../../models/resolution.ts';
import { gatewayOperationFacts, type GatewayAuth, type UsageEntry } from '../../common/facts.ts';
import { createMeasurePerformanceStage } from '../../common/stages/measure-performance.ts';
import {
  createProviderDispatchStage,
  providerTargetsForOperation,
} from '../../common/stages/provider-dispatch.ts';
import { recordUsageStage } from '../../common/stages/record-usage.ts';
import { isOpenAIImagesCompletedEvent } from '../common/lib/usage.ts';
import { createOpenAIImagesComputeUsageStage } from '../common/stages/compute-usage.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { required, type Deferred } from '@floway-dev/pipeline';
import type { OpenAIImagesGenerationsPayload } from '@floway-dev/protocols/openai-images';
import type { UpstreamKind, UpstreamOutcome, UpstreamPlugin } from '@floway-dev/upstream';

export const createOpenAIImagesGenerationsEgressPipeline = (
  plugins: Readonly<Partial<Record<UpstreamKind, UpstreamPlugin>>>,
) => gatewayOperationFacts<'openaiImagesGenerations'>().compose('openai-images-generations:egress', {
  entry: {
    'http.headers': required<HttpHeaders>(),
    auth: required<GatewayAuth>(),
    candidate: required<ModelCandidate>(),
    payload: required<OpenAIImagesGenerationsPayload>(),
  },
  exit: {
    http: required<HttpResponseFact | null>(),
    outcome: required<UpstreamOutcome<'openaiImagesGenerations'>>(),
    usage: required<Deferred<readonly UsageEntry[]>>(),
  },
  stages: [
    recordUsageStage,
    createMeasurePerformanceStage<'openaiImagesGenerations'>({
      operation: 'image_generation',
      isTerminalComplete: isOpenAIImagesCompletedEvent,
    }),
    createOpenAIImagesComputeUsageStage<'openaiImagesGenerations'>('openai-images-generations:compute-usage'),
  ],
  ending: createProviderDispatchStage<'openaiImagesGenerations'>({
    name: 'openai-images-generations:provider-dispatch',
  }),
  targets: providerTargetsForOperation(plugins, 'openaiImagesGenerations'),
});
