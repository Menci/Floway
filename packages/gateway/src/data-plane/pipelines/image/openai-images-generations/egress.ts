import {
  extractOpenAIImagesUsage,
  isOpenAIImagesCompletedEvent,
} from './lib/usage.ts';
import type { ModelCandidate } from '../../../models/resolution.ts';
import { gatewayOperationFacts, type UsageEntry } from '../../common/facts.ts';
import type { GatewayServices } from '../../common/services.ts';
import { createComputeUsageStage } from '../../common/stages/compute-usage.ts';
import {
  createDispatchUpstreamStage,
  providerTargetsForOperation,
} from '../../common/stages/dispatch-upstream.ts';
import { createMeasurePerformanceStage } from '../../common/stages/measure-performance.ts';
import { recordUsageStage } from '../../common/stages/record-usage.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { required, type Deferred, type Pipeline } from '@floway-dev/pipeline';
import type { OpenAIImagesGenerationsPayload } from '@floway-dev/protocols/openai-images';
import type { UpstreamKind, UpstreamOutcome, UpstreamPlugin } from '@floway-dev/upstream';

export interface OpenAIImagesGenerationsEgressEntry {
  readonly 'http.headers': HttpHeaders;
  readonly candidate: ModelCandidate;
  readonly payload: OpenAIImagesGenerationsPayload;
}

export interface OpenAIImagesGenerationsEgressExit {
  readonly http: HttpResponseFact | null;
  readonly outcome: UpstreamOutcome<'openaiImagesGenerations'>;
  readonly usage: Deferred<readonly UsageEntry[]>;
}

export type OpenAIImagesGenerationsEgressPipeline = Pipeline<
  OpenAIImagesGenerationsEgressEntry,
  OpenAIImagesGenerationsEgressExit,
  GatewayServices,
  keyof OpenAIImagesGenerationsEgressEntry,
  keyof OpenAIImagesGenerationsEgressExit
>;

export const createOpenAIImagesGenerationsEgressPipeline = (
  plugins: ReadonlyMap<UpstreamKind, UpstreamPlugin>,
): OpenAIImagesGenerationsEgressPipeline =>
  gatewayOperationFacts<'openaiImagesGenerations'>().compose('image:openai-images-generations:egress', {
    entry: {
      'http.headers': required<HttpHeaders>(),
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
      createComputeUsageStage<'openaiImagesGenerations'>({
        name: 'compute-usage:openai-images-generations',
        extractFromResult: value => extractOpenAIImagesUsage(value),
        createStreamReader: () => item => extractOpenAIImagesUsage(item.data),
      }),
    ],
    ending: createDispatchUpstreamStage<'openaiImagesGenerations'>({
      name: 'dispatch-upstream:openai-images-generations',
    }),
    targets: providerTargetsForOperation(plugins, 'openaiImagesGenerations'),
  });
