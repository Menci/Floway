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
import type { OpenAIImagesEditsPayload } from '@floway-dev/protocols/openai-images';
import type { UpstreamKind, UpstreamOutcome, UpstreamPlugin } from '@floway-dev/upstream';

export const createOpenAIImagesEditsEgressPipeline = (
  plugins: Readonly<Partial<Record<UpstreamKind, UpstreamPlugin>>>,
) => gatewayOperationFacts<'openaiImagesEdits'>().compose('openai-images-edits:egress', {
  entry: {
    'http.headers': required<HttpHeaders>(),
    auth: required<GatewayAuth>(),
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
    createOpenAIImagesComputeUsageStage<'openaiImagesEdits'>('openai-images-edits:compute-usage'),
  ],
  ending: createProviderDispatchStage<'openaiImagesEdits'>({
    name: 'openai-images-edits:provider-dispatch',
  }),
  targets: providerTargetsForOperation(plugins, 'openaiImagesEdits'),
});
