import type { ModelCandidate } from '../../../../models/resolution.ts';
import { gatewayOperationFacts, type UsageEntry } from '../../../common/facts.ts';
import { telemetryModelIdentity } from '../../../common/lib/usage.ts';
import { billableUsageFromOpenAIChatCompletionsEvent } from '../lib/usage.ts';
import { optional, required, type Deferred } from '@floway-dev/pipeline';
import type { BillableUsage } from '@floway-dev/protocols/common';
import type { UpstreamOutcome } from '@floway-dev/upstream';

export const computeOpenAIChatCompletionsUsageStage = gatewayOperationFacts<'openaiChatCompletions'>().defineStage({
  name: 'compute-usage:openai-chat-completions',
  through: {
    request: {
      needs: {
        candidate: required<ModelCandidate>(),
      },
    },
    response: {
      needs: {
        outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
        usageModelKey: optional<string>(),
      },
      provides: {
        outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
        usage: required<Deferred<readonly UsageEntry[]>>(),
      },
      consumes: ['usageModelKey'],
    },
  },
  execute: async (facts, scope) => {
    const back = await scope.next(facts);
    const { usageModelKey, ...rest } = back;

    if (back.outcome.kind === 'error') {
      const usage = scope.createDeferred<readonly UsageEntry[]>(async () => []);
      return { ...rest, usage };
    }

    const modelIdentity = telemetryModelIdentity(facts.candidate, usageModelKey);
    if (back.outcome.kind === 'result') {
      const usage = scope.createDeferred<readonly UsageEntry[]>(async () => [
        { modelIdentity, billableUsage: null },
      ]);
      return { ...rest, usage };
    }

    let resolveUsage!: (entries: readonly UsageEntry[]) => void;
    let rejectUsage!: (error: unknown) => void;
    const usagePromise = new Promise<readonly UsageEntry[]>((resolve, reject) => {
      resolveUsage = resolve;
      rejectUsage = reject;
    });
    // Avoid premature unhandledRejection before the deferred reader attaches.
    void usagePromise.catch(() => undefined);

    const usage = scope.createDeferred<readonly UsageEntry[]>(async () => await usagePromise);

    const stream = scope.wrapStream(back.outcome.stream, async function* (inner, producer) {
      const cursor = producer.read(inner);
      const warn = (message: string) => producer.log.warn(message);
      let observedUsage: BillableUsage | null = null;
      let sawError = false;
      let reachedNativeDone = false;
      let panicked = false;

      try {
        for await (const item of cursor) {
          if (!item.ok) {
            sawError = true;
            yield item;
            return;
          }
          const reported = billableUsageFromOpenAIChatCompletionsEvent(item.value, warn);
          if (reported !== null) observedUsage = reported;
          yield item;
        }
        reachedNativeDone = true;
      } catch (panic) {
        panicked = true;
        rejectUsage(panic);
        throw panic;
      } finally {
        if (!panicked) {
          if (observedUsage !== null) {
            resolveUsage([{ modelIdentity, billableUsage: observedUsage }]);
          } else if (reachedNativeDone && !sawError) {
            resolveUsage([{ modelIdentity, billableUsage: null }]);
          } else {
            resolveUsage([]);
          }
        }
      }
    });

    return {
      ...rest,
      outcome: { kind: 'stream', stream },
      usage,
    };
  },
});
