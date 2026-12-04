import {
  defineGatewayOpFacts,
  type GatewayOpRequestFacts,
  type GatewayOpResponseFacts,
  type GatewayServices,
  type UsageEntry,
} from './facts.ts';
import { persistPerformanceSample } from '../../shared/telemetry/performance.ts';
import { optional, required, type Stage } from '@floway-dev/pipeline';
import type {
  PerformanceOperation,
  PerformanceTelemetryContext,
  UpstreamOp,
  UpstreamOutcome,
  UpstreamStreamEvent,
} from '@floway-dev/upstream';

export interface MeasurePerformanceStageOptions<Op extends UpstreamOp> {
  readonly name?: string;
  readonly operation: PerformanceOperation;
  readonly isFirstOutputToken?: [UpstreamStreamEvent<Op>] extends [never]
    ? never
    : (event: UpstreamStreamEvent<Op>) => boolean;
  readonly isInBandError?: [UpstreamStreamEvent<Op>] extends [never]
    ? never
    : (event: UpstreamStreamEvent<Op>) => boolean;
}

const sumOutputTokens = (entries: readonly UsageEntry[]): number => {
  let total = 0;
  for (const entry of entries) {
    const raw = entry.quantities.output_tokens;
    if (raw !== undefined) total += Number(raw);
  }
  return total;
};

export const createMeasurePerformanceStage = <Op extends UpstreamOp>(
  options: MeasurePerformanceStageOptions<Op>,
): Stage<GatewayOpRequestFacts<Op>, GatewayOpResponseFacts<Op>, GatewayServices, 'through'> => {
  const space = defineGatewayOpFacts<Op>();
  const stageName = options.name ?? `gateway:measure-performance:${options.operation}`;

  return space.defineStage({
    name: stageName,
    through: {
      request: {
        needs: { candidate: required },
      },
      response: {
        needs: {
          outcome: required,
          usage: optional,
        },
        provides: {
          outcome: required,
        },
      },
    },
    execute: async (facts, scope) => {
      let upstreamCallStartedAt: number | null = null;
      let firstOutputTokenAt: number | null = null;

      const answer = await scope.services.withInferenceDialHook(
        () => {
          if (firstOutputTokenAt === null) {
            upstreamCallStartedAt = performance.now();
          }
        },
        () => scope.next(facts),
      );

      const telemetry: PerformanceTelemetryContext = {
        keyId: scope.services.auth.apiKey.id,
        model: facts.candidate.model.id,
        upstream: facts.candidate.upstream.id,
        operation: options.operation,
        runtimeLocation: scope.services.runtimeLocation,
      };

      const usagePromise = answer.usage === undefined ? null : scope.read(answer.usage);

      if (answer.outcome.kind === 'error') {
        // Local errors and aborted calls are excluded from performance recording.
        if (answer.outcome.error.source === 'local' || scope.signal.aborted) {
          return answer;
        }
        const finishedAt = performance.now();
        scope.services.dump?.setTtftMs(null);
        scope.detach(async workerScope => {
          await persistPerformanceSample(workerScope.services.gatewayRepo, {
            telemetry,
            failed: true,
            ttftMs: null,
            firstOutputTokenAt: null,
            outputTokens: 0,
            requestFinishedAt: finishedAt,
          });
        });
        return answer;
      }

      if (answer.outcome.kind === 'result') {
        const finishedAt = performance.now();
        scope.services.dump?.setTtftMs(null);
        scope.detach(async workerScope => {
          const outputTokens = usagePromise === null ? 0 : sumOutputTokens(await usagePromise);
          await persistPerformanceSample(workerScope.services.gatewayRepo, {
            telemetry,
            failed: false,
            ttftMs: null,
            firstOutputTokenAt: null,
            outputTokens,
            requestFinishedAt: finishedAt,
          });
        });
        return answer;
      }

      const isFirstOutputToken = options.isFirstOutputToken as
        | ((event: UpstreamStreamEvent<Op>) => boolean)
        | undefined;
      const isInBandError = options.isInBandError as
        | ((event: UpstreamStreamEvent<Op>) => boolean)
        | undefined;

      const wrappedStream = scope.wrapStream(answer.outcome.stream, (cursor, producer) => (async function* () {
        let reachedNativeDone = false;
        let sawErr = false;
        let sawNonAbortErr = false;
        let sawInBandError = false;
        let panicked = false;
        let ttftMs: number | null = null;

        try {
          for await (const item of cursor) {
            if (!item.ok) {
              sawErr = true;
              const isAbortErr = item.error.kind === 'aborted'
                || (item.error.kind === 'transport' && item.error.error.kind === 'aborted');
              if (!isAbortErr && !producer.signal.aborted) sawNonAbortErr = true;
              yield item;
              return;
            }
            if (
              firstOutputTokenAt === null
              && isFirstOutputToken?.(item.value)
            ) {
              firstOutputTokenAt = performance.now();
              ttftMs = upstreamCallStartedAt !== null
                ? Math.round(firstOutputTokenAt - upstreamCallStartedAt)
                : null;
              producer.services.dump?.setTtftMs(ttftMs);
            }
            if (isInBandError?.(item.value)) {
              sawInBandError = true;
            }
            yield item;
          }
          reachedNativeDone = true;
        } catch (error) {
          panicked = true;
          throw error;
        } finally {
          if (firstOutputTokenAt === null) {
            producer.services.dump?.setTtftMs(null);
          }
          if (!panicked) {
            const finishedAt = performance.now();
            const succeeded = reachedNativeDone && !sawErr && !sawInBandError;
            // Abort-first three-state rule:
            // 1. succeeded -> record success even if signal.aborted is true;
            // 2. sawNonAbortErr -> record error (already failed before any teardown abort);
            // 3. !succeeded && signal.aborted -> exclude from performance recording;
            // 4. !succeeded && !signal.aborted -> record error.
            if (succeeded || sawNonAbortErr || !producer.signal.aborted) {
              const failed = !succeeded;
              const recordedTtftMs = ttftMs;
              const recordedFirstOutputTokenAt = firstOutputTokenAt;
              producer.detach(async workerScope => {
                const outputTokens = usagePromise === null ? 0 : sumOutputTokens(await usagePromise);
                await persistPerformanceSample(workerScope.services.gatewayRepo, {
                  telemetry,
                  failed,
                  ttftMs: recordedTtftMs,
                  firstOutputTokenAt: recordedFirstOutputTokenAt,
                  outputTokens,
                  requestFinishedAt: finishedAt,
                });
              });
            }
          }
        }
      })());

      return {
        ...answer,
        outcome: { kind: 'stream', stream: wrappedStream } as UpstreamOutcome<Op>,
      };
    },
  });
};
