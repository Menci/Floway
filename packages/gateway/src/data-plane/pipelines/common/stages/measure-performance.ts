import { attemptTtftMs, type AttemptTiming } from '../../../../dump/attempt-timing.ts';
import { gatewayFactsFor, type UsageObservation } from '../facts.ts';
import { currentHour } from '../lib/telemetry/hour.ts';
import { recordPerformanceMeasurement } from '../lib/telemetry/performance.ts';
import type { GatewayServices } from '../services.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required, type Deferred, type ProducerScope } from '@floway-dev/pipeline';
import type {
  PerformanceOperation,
  UpstreamEvent,
  UpstreamModelSnapshot,
  UpstreamOperation,
  UpstreamOutcome,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

export interface MeasurePerformanceOptions<Op extends UpstreamOperation> {
  readonly name?: string;
  readonly operation: PerformanceOperation;
  readonly isFirstOutput?: (event: UpstreamEvent<Op>) => boolean;
  readonly isInBandErrorEvent?: (event: UpstreamEvent<Op>) => boolean;
}

export const createMeasurePerformanceStage = <Op extends UpstreamOperation>(
  options: MeasurePerformanceOptions<Op>,
) => {
  const { defineStage } = gatewayFactsFor<Op>();
  return defineStage({
    name: options.name ?? 'measure-performance',
    through: {
      request: {
        needs: {
          upstream: required<UpstreamSnapshot>(),
          model: required<UpstreamModelSnapshot>(),
        },
        provides: {},
        consumes: [],
      },
      response: {
        needs: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<Op>>(),
          usage: required<Deferred<UsageObservation>>(),
        },
        provides: {
          outcome: required<UpstreamOutcome<Op>>(),
          usage: required<Deferred<UsageObservation>>(),
        },
        consumes: [],
      },
    },
    async execute(facts, scope) {
      const answer = await scope.next(facts);
      const { http, outcome, usage: sourceUsage } = answer;
      const upstreamId = facts.upstream.id;
      const modelId = facts.model.id;

      const detachSample = (
        producer: ProducerScope<GatewayServices>,
        sample: { readonly failed: boolean; readonly ttftMs: number | null; readonly tpotUs?: number },
      ): void => {
        producer.detach(async worker => {
          try {
            await recordPerformanceMeasurement(
              worker.services.repo,
              {
                keyId: worker.services.auth.apiKey.id,
                runtimeLocation: worker.services.runtimeLocation,
                operation: options.operation,
                upstream: upstreamId,
                model: modelId,
                hour: currentHour(),
              },
              sample,
            );
          } catch (error) {
            worker.log.withError(error).error('Failed to record performance');
            throw error;
          }
        });
      };

      if (outcome.kind === 'error') {
        if (scope.signal.aborted || outcome.source === 'local') {
          return answer;
        }
        detachSample(scope, { failed: true, ttftMs: null });
        return answer;
      }

      if (outcome.kind === 'result') {
        detachSample(scope, { failed: false, ttftMs: null });
        return answer;
      }

      let observed!: Promise<UsageObservation>;
      const usage = scope.wrapDeferred(sourceUsage, (inner, producer) => {
        observed = producer.read(inner);
        return observed;
      });
      // Observe rejection on the internal reference so aborting before usage
      // settles never produces an unhandled rejection outside the returned deferred.
      void observed.catch(() => undefined);

      const timing: AttemptTiming = {
        upstreamCallStartedAt: http?.startedAt ?? null,
        firstOutputTokenAt: null,
      };

      const finishStream = (producer: ProducerScope<GatewayServices>, failed: boolean): void => {
        const finishedAt = performance.now();
        producer.detach(async worker => {
          try {
            const observation = await observed;
            const outputTokens = observation.kind === 'observed'
              ? observation.usage.reduce((sum, entry) => sum + Number(entry.quantities.output_tokens ?? '0'), 0)
              : 0;
            if (outputTokens < 0) throw new RangeError(`Negative output token count: ${outputTokens}`);
            const ttftMs = (failed && outputTokens === 0) || options.operation !== 'chat'
              ? null
              : attemptTtftMs(timing);
            const tpotUs = ttftMs !== null && timing.firstOutputTokenAt !== null && outputTokens >= 2
              ? Math.round((finishedAt - timing.firstOutputTokenAt) * 1_000 / (outputTokens - 1))
              : undefined;
            await recordPerformanceMeasurement(
              worker.services.repo,
              {
                keyId: worker.services.auth.apiKey.id,
                runtimeLocation: worker.services.runtimeLocation,
                operation: options.operation,
                upstream: upstreamId,
                model: modelId,
                hour: currentHour(),
              },
              { failed, ttftMs, ...(tpotUs === undefined ? {} : { tpotUs }) },
            );
          } catch (error) {
            worker.log.withError(error).error('Failed to record performance');
            throw error;
          }
        });
      };

      const stream = scope.wrapStream(outcome.stream, async function* (source, producer) {
        let sawInBandError = false;
        for await (const item of producer.read(source)) {
          if (!item.ok) {
            if (!producer.signal.aborted) {
              finishStream(producer, true);
            }
            yield item;
            return;
          }
          if (timing.firstOutputTokenAt === null && options.isFirstOutput?.(item.value)) {
            timing.firstOutputTokenAt = performance.now();
          }
          if (options.isInBandErrorEvent?.(item.value)) {
            sawInBandError = true;
          }
          yield item;
        }
        finishStream(producer, sawInBandError);
      });

      return { ...answer, outcome: { ...outcome, stream }, usage };
    },
  });
};
