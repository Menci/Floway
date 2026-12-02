import type { TokenUsage } from '../../../../../repo/types.ts';
import type { ModelCandidate } from '../../../../models/resolution.ts';
import { gatewayOperationFacts, type UsageEntry } from '../../../common/facts.ts';
import {
  requestOnlyUsageMeasurement,
  telemetryModelIdentity,
  tokenUsageMeasurement,
} from '../../../common/lib/usage.ts';
import { extractOpenAIImagesTokenUsage, isOpenAIImagesCompletedEvent } from '../lib/usage.ts';
import { optional, required, type Deferred } from '@floway-dev/pipeline';
import type { UpstreamOutcome } from '@floway-dev/upstream';

export type OpenAIImagesOperation = 'openaiImagesGenerations' | 'openaiImagesEdits';

export const createOpenAIImagesComputeUsageStage = <Op extends OpenAIImagesOperation>(name: string) =>
  gatewayOperationFacts<Op>().defineStage({
    name,
    through: {
      request: {
        needs: {
          candidate: required<ModelCandidate>(),
        },
      },
      response: {
        needs: {
          outcome: required<UpstreamOutcome<Op>>(),
          usageModelKey: optional<string>(),
        },
        provides: {
          outcome: required<UpstreamOutcome<Op>>(),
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
        const parsed = extractOpenAIImagesTokenUsage(back.outcome.value);
        const measurement = parsed !== null ? tokenUsageMeasurement(parsed) : requestOnlyUsageMeasurement();
        const usage = scope.createDeferred<readonly UsageEntry[]>(async () => [{
          modelIdentity,
          billableUsage: null,
          measurement,
        }]);
        return { ...rest, usage };
      }

      let settled = false;
      let resolveEntries!: (entries: readonly UsageEntry[]) => void;
      let rejectEntries!: (error: unknown) => void;
      const entriesPromise = new Promise<readonly UsageEntry[]>((resolve, reject) => {
        resolveEntries = resolve;
        rejectEntries = reject;
      });
      void entriesPromise.catch(() => undefined);
      const settle = (entries: readonly UsageEntry[]): void => {
        if (settled) return;
        settled = true;
        resolveEntries(entries);
      };
      const fail = (error: unknown): void => {
        if (settled) return;
        settled = true;
        rejectEntries(error);
      };

      const stream = scope.wrapStream(back.outcome.stream, async function* (inner, producer) {
        const cursor = producer.read(inner);
        let observedUsage: TokenUsage | null = null;
        let observedCompleted = false;
        let observedErr = false;
        let reachedNativeDone = false;
        let panicked = false;

        try {
          for await (const item of cursor) {
            if (!item.ok) {
              observedErr = true;
              yield item;
              return;
            }
            const extracted = extractOpenAIImagesTokenUsage(item.value.data);
            if (extracted !== null) {
              observedUsage = extracted;
            }
            if (isOpenAIImagesCompletedEvent(item.value)) {
              observedCompleted = true;
            }
            yield item;
          }
          reachedNativeDone = true;
        } catch (panic) {
          panicked = true;
          fail(panic);
          throw panic;
        } finally {
          if (!panicked) {
            if (observedUsage !== null) {
              settle([{
                modelIdentity,
                billableUsage: null,
                measurement: tokenUsageMeasurement(observedUsage),
              }]);
            } else if (observedCompleted || (reachedNativeDone && !observedErr)) {
              settle([{
                modelIdentity,
                billableUsage: null,
                measurement: requestOnlyUsageMeasurement(),
              }]);
            } else {
              settle([]);
            }
          }
        }
      });

      const usage = scope.createDeferred<readonly UsageEntry[]>(async () => await entriesPromise);
      return {
        ...rest,
        outcome: { kind: 'stream', stream },
        usage,
      };
    },
  });
