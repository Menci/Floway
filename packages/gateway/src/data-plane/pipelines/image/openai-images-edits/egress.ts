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
import type { OpenAIImagesEditsPayload } from '@floway-dev/protocols/openai-images';
import type { UpstreamKind, UpstreamOutcome, UpstreamPlugin } from '@floway-dev/upstream';

export interface OpenAIImagesEditsEgressEntry {
  readonly 'http.headers': HttpHeaders;
  readonly candidate: ModelCandidate;
  readonly payload: OpenAIImagesEditsPayload;
}

export interface OpenAIImagesEditsEgressExit {
  readonly http: HttpResponseFact | null;
  readonly outcome: UpstreamOutcome<'openaiImagesEdits'>;
  readonly usage: Deferred<readonly UsageEntry[]>;
}

export type OpenAIImagesEditsEgressPipeline = Pipeline<
  OpenAIImagesEditsEgressEntry,
  OpenAIImagesEditsEgressExit,
  GatewayServices,
  keyof OpenAIImagesEditsEgressEntry,
  keyof OpenAIImagesEditsEgressExit
>;

export const createOpenAIImagesEditsEgressPipeline = (
  plugins: ReadonlyMap<UpstreamKind, UpstreamPlugin>,
): OpenAIImagesEditsEgressPipeline =>
  gatewayOperationFacts<'openaiImagesEdits'>().compose('image:openai-images-edits:egress', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      candidate: required<ModelCandidate>(),
      payload: required<OpenAIImagesEditsPayload>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiImagesEdits'>>(),
      usage: required<Deferred<readonly UsageEntry[]>>(),
    },
    stages: [
      recordUsageStage,
      createMeasurePerformanceStage<'openaiImagesEdits'>({
        operation: 'image_edit',
        isTerminalComplete: isOpenAIImagesCompletedEvent,
      }),
      createComputeUsageStage<'openaiImagesEdits'>({
        name: 'compute-usage:openai-images-edits',
        extractFromResult: value => extractOpenAIImagesUsage(value),
        createStreamReader: () => item => extractOpenAIImagesUsage(item.data),
      }),
    ],
    ending: createDispatchUpstreamStage<'openaiImagesEdits'>({
      name: 'dispatch-upstream:openai-images-edits',
    }),
    targets: providerTargetsForOperation(plugins, 'openaiImagesEdits'),
  });
