import type { ModelCandidate } from '../../../../models/resolution.ts';
import { gatewayOperationFacts, type UsageEntry } from '../../../common/facts.ts';
import { telemetryModelIdentity } from '../../../common/lib/usage.ts';
import { billableUsageFromOpenAIResponsesResult } from '../../openai-responses/lib/usage.ts';
import { optional, required, type Deferred } from '@floway-dev/pipeline';
import type { UpstreamOutcome } from '@floway-dev/upstream';

export const computeOpenAIResponsesCompactUsageStage = gatewayOperationFacts<'openaiResponsesCompact'>().defineStage({
  name: 'openai-responses-compact:compute-usage',
  through: {
    request: {
      needs: {
        candidate: required<ModelCandidate>(),
      },
    },
    response: {
      needs: {
        outcome: required<UpstreamOutcome<'openaiResponsesCompact'>>(),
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

    if (back.outcome.kind === 'error') {
      const usage = scope.createDeferred<readonly UsageEntry[]>(async () => []);
      return { ...rest, usage };
    }

    if (back.outcome.kind === 'result') {
      const billableUsage = billableUsageFromOpenAIResponsesResult(
        back.outcome.value,
        message => scope.log.warn(message),
      );
      const usage = scope.createDeferred<readonly UsageEntry[]>(async () => [{
        modelIdentity,
        billableUsage,
      }]);
      return { ...rest, usage };
    }

    const usage = scope.createDeferred<readonly UsageEntry[]>(async () => []);
    return { ...rest, usage };
  },
});
