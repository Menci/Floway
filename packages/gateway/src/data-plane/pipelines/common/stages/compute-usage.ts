import { gatewayFactsFor, type UsageObservation } from '../facts.ts';
import type { UsageMeasurement } from '../lib/telemetry/usage.ts';
import type { GatewayServices } from '../services.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { optional, required, type Deferred, type ProducerScope } from '@floway-dev/pipeline';
import type {
  ProtocolStreamError,
  UpstreamEvent,
  UpstreamModelSnapshot,
  UpstreamOperation,
  UpstreamOutcome,
  UpstreamPayload,
  UpstreamResult,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

export interface StreamUsageReader<Event> {
  frame(event: Event): readonly UsageMeasurement[] | undefined;
  done(): readonly UsageMeasurement[] | null;
  error?(error: ProtocolStreamError): readonly UsageMeasurement[] | undefined;
}

export interface ComputeUsageContext<Op extends UpstreamOperation> {
  readonly upstream: UpstreamSnapshot;
  readonly model: UpstreamModelSnapshot;
  readonly payload: UpstreamPayload<Op>;
  readonly http: HttpResponseFact | null;
  readonly log: ProducerScope<GatewayServices>['log'];
}

export interface ComputeUsageOptions<Op extends UpstreamOperation> {
  readonly name?: string;
  readonly emptyBillable?: boolean;
  readonly result?: (
    result: UpstreamResult<Op>,
    context: ComputeUsageContext<Op>,
  ) => readonly UsageMeasurement[] | null;
  readonly stream?: (
    context: ComputeUsageContext<Op>,
  ) => StreamUsageReader<UpstreamEvent<Op>>;
}

const toObservation = (
  measurements: readonly UsageMeasurement[],
  modelKey: string,
): UsageObservation => {
  if (measurements.length === 0) return { kind: 'observed', usage: [] };
  if (modelKey === '') {
    throw new Error('The upstream returned billable usage without a dispatched model key');
  }
  return {
    kind: 'observed',
    usage: measurements.map(({ quantities, pricingFacts, dumpTokenUsage }) => ({
      quantities,
      pricingFacts,
      reported: dumpTokenUsage !== null || Object.keys(quantities).length > 0,
    })),
    modelKey,
  };
};

export const createComputeUsageStage = <Op extends UpstreamOperation>(
  options: ComputeUsageOptions<Op>,
) => {
  const { defineStage } = gatewayFactsFor<Op>();
  return defineStage({
    name: options.name ?? 'compute-usage',
    through: {
      request: {
        needs: {
          upstream: required<UpstreamSnapshot>(),
          model: required<UpstreamModelSnapshot>(),
          payload: required<UpstreamPayload<Op>>(),
        },
        provides: {},
        consumes: [],
      },
      response: {
        needs: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<Op>>(),
          usageModelKey: optional<string>(),
        },
        provides: {
          outcome: required<UpstreamOutcome<Op>>(),
          usage: required<Deferred<UsageObservation>>(),
        },
        consumes: ['usageModelKey'],
      },
    },
    async execute(facts, scope) {
      const { usageModelKey, outcome, ...rest } = await scope.next(facts);
      const modelKey = usageModelKey ?? facts.model.upstreamModelId;
      const context: ComputeUsageContext<Op> = {
        upstream: facts.upstream,
        model: facts.model,
        payload: facts.payload,
        http: rest.http,
        log: scope.log,
      };

      if (outcome.kind === 'error') {
        const errorObservation: UsageObservation = scope.signal.aborted
          ? { kind: 'local' }
          : { kind: outcome.source === 'upstream' ? 'upstream-error' : 'local' };
        const usage = scope.createDeferred(async () => errorObservation);
        return { ...rest, outcome, usage };
      }

      if (outcome.kind === 'result') {
        if (options.emptyBillable) {
          const usage = scope.createDeferred(async (): Promise<UsageObservation> => ({ kind: 'observed', usage: [] }));
          return { ...rest, outcome, usage };
        }
        if (options.result === undefined) {
          throw new Error('A scalar outcome requires a usage reader');
        }
        const measurements = options.result(outcome.result, context);
        const observed: UsageObservation = measurements === null
          ? (scope.signal.aborted ? { kind: 'local' } : { kind: 'upstream-error' })
          : toObservation(measurements, modelKey);
        const usage = scope.createDeferred(async () => observed);
        return { ...rest, outcome, usage };
      }

      if (options.emptyBillable) {
        const usage = scope.createDeferred(async (): Promise<UsageObservation> => ({ kind: 'observed', usage: [] }));
        return { ...rest, outcome, usage };
      }
      const createReader = options.stream;
      if (createReader === undefined) {
        throw new Error('A stream outcome requires a usage reader');
      }

      const observation = Promise.withResolvers<UsageObservation>();
      const stream = scope.wrapStream(outcome.stream, async function* (source, producer) {
        let reported = false;
        try {
          const reader = createReader({ ...context, log: producer.log });
          for await (const item of producer.read(source)) {
            if (!item.ok) {
              if (!reported) {
                if (producer.signal.aborted) {
                  observation.resolve({ kind: 'local' });
                } else {
                  const partial = reader.error?.(item.error);
                  observation.resolve(
                    partial === undefined ? { kind: 'upstream-error' } : toObservation(partial, modelKey),
                  );
                }
                reported = true;
              }
              yield item;
              return;
            }
            if (!reported) {
              const observed = reader.frame(item.value);
              if (observed !== undefined) {
                observation.resolve(toObservation(observed, modelKey));
                reported = true;
              }
            }
            yield item;
          }
          if (!reported) {
            const final = reader.done();
            observation.resolve(
              final === null
                ? (producer.signal.aborted ? { kind: 'local' } : { kind: 'upstream-error' })
                : toObservation(final, modelKey),
            );
            reported = true;
          }
        } catch (error) {
          if (!reported) {
            observation.reject(error);
            reported = true;
          }
          throw error;
        }
      });
      const usage = scope.createDeferred(() => observation.promise);

      return { ...rest, outcome: { ...outcome, stream }, usage };
    },
  });
};
