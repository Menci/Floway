import type { ModelCandidate } from '../../../../models/resolution.ts';
import { gatewayOperationFacts, type UsageEntry } from '../../../common/facts.ts';
import { telemetryModelIdentity } from '../../../common/lib/usage.ts';
import { billableUsageFromOpenAICompletionsUsage } from '../lib/usage.ts';
import { optional, required, type Deferred } from '@floway-dev/pipeline';
import { isOpenAIUsageOnlyEventShape } from '@floway-dev/protocols/common';
import type { UpstreamOutcome } from '@floway-dev/upstream';

export const computeOpenAICompletionsUsageStage = gatewayOperationFacts<'openaiCompletions'>().defineStage({
  name: 'compute-usage:openai-completions',
  through: {
    request: {
      needs: {
        candidate: required<ModelCandidate>(),
      },
    },
    response: {
      needs: {
        outcome: required<UpstreamOutcome<'openaiCompletions'>>(),
        usageModelKey: optional<string>(),
      },
      provides: {
        outcome: required<UpstreamOutcome<'openaiCompletions'>>(),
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
    const declaredExclusive = facts.candidate.model.enabledFlags.includes('usage-exclusive-cached-tokens');
    const identity = `${facts.candidate.upstream.id}/${facts.candidate.model.id}`;

    if (back.outcome.kind === 'result') {
      const root = back.outcome.value as unknown as {
        readonly usage?: unknown;
        readonly service_tier?: string | null;
      };
      const billableUsage = billableUsageFromOpenAICompletionsUsage(
        root.usage,
        root.service_tier,
        declaredExclusive,
        identity,
        message => scope.log.warn(message),
      );
      const usage = scope.createDeferred<readonly UsageEntry[]>(async () => [
        { modelIdentity, billableUsage },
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
      let usageOnlyBlock: unknown = null;
      let fallbackUsageBlock: unknown = null;
      let serviceTier: string | null | undefined;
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
          const eventRoot = item.value as unknown as {
            readonly service_tier?: string | null;
            readonly usage?: unknown;
          };
          if (eventRoot.service_tier !== undefined) {
            serviceTier = eventRoot.service_tier;
          }
          if (isOpenAIUsageOnlyEventShape(item.value)) {
            usageOnlyBlock = eventRoot.usage;
          } else if (usageOnlyBlock === null && eventRoot.usage != null) {
            fallbackUsageBlock = eventRoot.usage;
          }
          yield item;
        }
        reachedNativeDone = true;
      } catch (panic) {
        panicked = true;
        rejectUsage(panic);
        throw panic;
      } finally {
        if (!panicked) {
          const observedBlock = usageOnlyBlock ?? fallbackUsageBlock;
          const billableUsage = observedBlock === null
            ? null
            : billableUsageFromOpenAICompletionsUsage(observedBlock, serviceTier, declaredExclusive, identity, warn);
          if (billableUsage !== null) {
            resolveUsage([{ modelIdentity, billableUsage }]);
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
