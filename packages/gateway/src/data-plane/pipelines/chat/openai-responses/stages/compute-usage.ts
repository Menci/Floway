import type { ModelCandidate } from '../../../../models/resolution.ts';
import { gatewayOperationFacts, type UsageEntry } from '../../../common/facts.ts';
import { telemetryModelIdentity } from '../../../common/lib/usage.ts';
import {
  billableUsageFromOpenAIResponsesEvent,
  billableUsageFromOpenAIResponsesResult,
} from '../lib/usage.ts';
import { optional, required, type Deferred } from '@floway-dev/pipeline';
import type { BillableUsage } from '@floway-dev/protocols/common';
import type { UpstreamOutcome } from '@floway-dev/upstream';

export const computeOpenAIResponsesUsageStage = gatewayOperationFacts<'openaiResponses'>().defineStage({
  name: 'openai-responses:compute-usage',
  through: {
    request: {
      needs: {
        candidate: required<ModelCandidate>(),
      },
    },
    response: {
      needs: {
        outcome: required<UpstreamOutcome<'openaiResponses'>>(),
        usageModelKey: optional<string>(),
      },
      provides: {
        outcome: required<UpstreamOutcome<'openaiResponses'>>(),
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

    let resolveUsage!: (entries: readonly UsageEntry[]) => void;
    let rejectUsage!: (reason: unknown) => void;
    const usagePromise = new Promise<readonly UsageEntry[]>((resolve, reject) => {
      resolveUsage = resolve;
      rejectUsage = reject;
    });
    // Suppress unhandled rejection while the deferred stays unopened in custody.
    void usagePromise.catch(() => undefined);

    const stream = scope.wrapStream(back.outcome.stream, async function* (inner, producer) {
      const cursor = producer.read(inner);
      const warn = (message: string) => producer.log.warn(message);
      let observed: BillableUsage | null = null;
      let reachedNormalEnd = false;
      let panicked = false;

      try {
        for await (const item of cursor) {
          if (!item.ok) {
            yield item;
            return;
          }
          const extracted = billableUsageFromOpenAIResponsesEvent(item.value, warn);
          if (extracted !== null) observed = extracted;
          yield item;
        }
        reachedNormalEnd = true;
      } catch (panic) {
        panicked = true;
        rejectUsage(panic);
        throw panic;
      } finally {
        if (!panicked) {
          if (observed !== null) {
            resolveUsage([{ modelIdentity, billableUsage: observed }]);
          } else if (reachedNormalEnd) {
            resolveUsage([{ modelIdentity, billableUsage: null }]);
          } else {
            resolveUsage([]);
          }
        }
      }
    });

    const usage = scope.createDeferred<readonly UsageEntry[]>(async () => await usagePromise);
    return {
      ...rest,
      outcome: { kind: 'stream', stream },
      usage,
    };
  },
});
