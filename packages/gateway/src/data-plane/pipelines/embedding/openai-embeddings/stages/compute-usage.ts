import { asJsonObject } from '../../../../../shared/json-helpers.ts';
import type { ModelCandidate } from '../../../../models/resolution.ts';
import { gatewayOperationFacts, type UsageEntry } from '../../../common/facts.ts';
import {
  requestOnlyUsageMeasurement,
  telemetryModelIdentity,
  tokenUsage,
  tokenUsageMeasurement,
} from '../../../common/lib/usage.ts';
import { optional, required, type Deferred } from '@floway-dev/pipeline';
import { finiteJsonNumberValue, type JsonObject } from '@floway-dev/protocols/common';
import type { UpstreamOutcome } from '@floway-dev/upstream';

const extractEmbeddingsUsageMeasurement = (body: JsonObject) => {
  const usage = asJsonObject(body.usage);
  if (!usage) return requestOnlyUsageMeasurement();
  const promptTokens = finiteJsonNumberValue(usage.prompt_tokens);
  if (promptTokens === undefined) return requestOnlyUsageMeasurement();
  return tokenUsageMeasurement(tokenUsage({ input: promptTokens }));
};

export const openaiEmbeddingsComputeUsageStage = gatewayOperationFacts<'openaiEmbeddings'>().defineStage({
  name: 'openai-embeddings:compute-usage',
  through: {
    request: {
      needs: {
        candidate: required<ModelCandidate>(),
      },
    },
    response: {
      needs: {
        outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
        usageModelKey: optional<string>(),
      },
      provides: {
        usage: required<Deferred<readonly UsageEntry[]>>(),
      },
      consumes: ['usageModelKey'],
    },
  },
  execute: async (facts, scope) => {
    const back = await scope.next(facts);
    const { usageModelKey, ...rest } = back;
    const modelIdentity = telemetryModelIdentity(facts.candidate, usageModelKey);

    const entries: readonly UsageEntry[] = back.outcome.kind === 'result'
      ? [{
          modelIdentity,
          billableUsage: null,
          measurement: extractEmbeddingsUsageMeasurement(back.outcome.value),
        }]
      : [];

    const usage = scope.createDeferred<readonly UsageEntry[]>(async () => entries);
    return { ...rest, usage };
  },
});
