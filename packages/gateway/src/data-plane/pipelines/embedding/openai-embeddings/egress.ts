import type { ModelCandidate } from '../../../models/resolution.ts';
import { gatewayOperationFacts, type UsageEntry } from '../../common/facts.ts';
import type { GatewayServices } from '../../common/services.ts';
import { createComputeUsageStage, type ExtractedUsage } from '../../common/stages/compute-usage.ts';
import {
  createDispatchUpstreamStage,
  providerTargetsForOperation,
} from '../../common/stages/dispatch-upstream.ts';
import { createMeasurePerformanceStage } from '../../common/stages/measure-performance.ts';
import { recordUsageStage } from '../../common/stages/record-usage.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { required, type Deferred, type Pipeline } from '@floway-dev/pipeline';
import { finiteJsonNumberValue, isJsonObject, type JsonObject } from '@floway-dev/protocols/common';
import type { OpenAIEmbeddingsPayload } from '@floway-dev/protocols/openai-embeddings';
import type { UpstreamKind, UpstreamOutcome, UpstreamPlugin } from '@floway-dev/upstream';

export interface OpenAIEmbeddingsEgressEntry {
  readonly 'http.headers': HttpHeaders;
  readonly candidate: ModelCandidate;
  readonly payload: OpenAIEmbeddingsPayload;
}

export interface OpenAIEmbeddingsEgressExit {
  readonly http: HttpResponseFact | null;
  readonly outcome: UpstreamOutcome<'openaiEmbeddings'>;
  readonly usage: Deferred<readonly UsageEntry[]>;
}

export type OpenAIEmbeddingsEgressPipeline = Pipeline<
  OpenAIEmbeddingsEgressEntry,
  OpenAIEmbeddingsEgressExit,
  GatewayServices,
  keyof OpenAIEmbeddingsEgressEntry,
  keyof OpenAIEmbeddingsEgressExit
>;

const extractOpenAIEmbeddingsUsage = (body: JsonObject): ExtractedUsage => {
  if (!isJsonObject(body.usage)) return null;
  const promptTokens = finiteJsonNumberValue(body.usage.prompt_tokens);
  if (promptTokens === undefined || promptTokens < 0) return null;
  return {
    billableUsage: {
      input: promptTokens,
      cacheRead: 0,
      cacheWrite: 0,
      cacheWrite1h: 0,
      output: 0,
    },
  };
};

export const createOpenAIEmbeddingsEgressPipeline = (
  plugins: ReadonlyMap<UpstreamKind, UpstreamPlugin>,
): OpenAIEmbeddingsEgressPipeline =>
  gatewayOperationFacts<'openaiEmbeddings'>().compose('embedding:openai-embeddings:egress', {
    entry: {
      'http.headers': required<HttpHeaders>(),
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
      createComputeUsageStage<'openaiEmbeddings'>({
        name: 'compute-usage:openai-embeddings',
        extractFromResult: extractOpenAIEmbeddingsUsage,
      }),
    ],
    ending: createDispatchUpstreamStage<'openaiEmbeddings'>({ name: 'dispatch-upstream:openai-embeddings' }),
    targets: providerTargetsForOperation(plugins, 'openaiEmbeddings'),
  });
