import { openaiEmbeddingsComputeUsageStage } from './stages/compute-usage.ts';
import type { ModelCandidate } from '../../../models/resolution.ts';
import { gatewayOperationFacts, type GatewayAuth, type UsageEntry } from '../../common/facts.ts';
import { createMeasurePerformanceStage } from '../../common/stages/measure-performance.ts';
import {
  createProviderDispatchStage,
  providerTargetsForOperation,
} from '../../common/stages/provider-dispatch.ts';
import { recordUsageStage } from '../../common/stages/record-usage.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { required, type Deferred } from '@floway-dev/pipeline';
import type { OpenAIEmbeddingsPayload } from '@floway-dev/protocols/openai-embeddings';
import type { UpstreamKind, UpstreamOutcome, UpstreamPlugin } from '@floway-dev/upstream';

export const createOpenAIEmbeddingsEgressPipeline = (
  plugins: Readonly<Partial<Record<UpstreamKind, UpstreamPlugin>>>,
) => gatewayOperationFacts<'openaiEmbeddings'>().compose('openai-embeddings:egress', {
  entry: {
    'http.headers': required<HttpHeaders>(),
    auth: required<GatewayAuth>(),
    candidate: required<ModelCandidate>(),
    payload: required<OpenAIEmbeddingsPayload>(),
  },
  exit: {
    http: required<HttpResponseFact | null>(),
    outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
    usage: required<Deferred<readonly UsageEntry[]>>(),
  },
  stages: [
    recordUsageStage,
    createMeasurePerformanceStage<'openaiEmbeddings'>({ operation: 'embeddings' }),
    openaiEmbeddingsComputeUsageStage,
  ],
  ending: createProviderDispatchStage<'openaiEmbeddings'>({ name: 'openai-embeddings:provider-dispatch' }),
  targets: providerTargetsForOperation(plugins, 'openaiEmbeddings'),
});
