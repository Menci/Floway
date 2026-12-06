import {
  defineGatewayOpSpace,
  type GatewayOpRequest,
  type GatewayOpResponse,
  type GatewayServices,
  type UsageEntry,
} from './space.ts';
import type { TokenUsage } from '../../../repo/types.ts';
import { requestOnlyUsageMeasurement, tokenUsageMeasurement } from '../../shared/telemetry/usage.ts';
import type { GatewayModelCandidate } from '../../upstreams/resolution.ts';
import { optional, required, transformStream, type Stage } from '@floway-dev/pipeline';
import {
  streamOutcome,
  type HttpResponseHead,
  type TelemetryModelIdentity,
  type UpstreamOp,
  type UpstreamOutcome,
  type UpstreamRequestPayload,
  type UpstreamResult,
  type UpstreamStreamEvent,
} from '@floway-dev/upstream';

export const telemetryIdentityForCandidate = (
  candidate: GatewayModelCandidate,
  usageModelKey?: string,
): TelemetryModelIdentity => ({
  model: candidate.model.id,
  upstream: candidate.upstream.id,
  modelKey: usageModelKey ?? candidate.model.upstreamModelId,
  pricing: candidate.model.pricing ?? null,
});

export const usageEntryFromTokenUsage = (
  identity: TelemetryModelIdentity,
  usage: TokenUsage | null,
): UsageEntry => {
  const measurement = tokenUsageMeasurement(usage);
  return {
    identity,
    quantities: measurement.quantities,
    pricingFacts: measurement.pricingFacts,
    dumpTokenUsage: measurement.dumpTokenUsage,
  };
};

export const requestOnlyUsageEntry = (identity: TelemetryModelIdentity): UsageEntry => {
  const measurement = requestOnlyUsageMeasurement();
  return {
    identity,
    quantities: measurement.quantities,
    pricingFacts: measurement.pricingFacts,
    dumpTokenUsage: measurement.dumpTokenUsage,
  };
};

export interface StreamUsageCompletionStatus {
  readonly completedNormally: boolean;
  readonly aborted: boolean;
  readonly panicked: boolean;
}

export interface StreamUsageAccumulator<TEvent> {
  observe(event: TEvent): void;
  finish(status: StreamUsageCompletionStatus): readonly UsageEntry[];
}

export interface ComputeUsageContext<Op extends UpstreamOp> {
  readonly candidate: GatewayModelCandidate;
  readonly identity: TelemetryModelIdentity;
  readonly payload: UpstreamRequestPayload<Op>;
  readonly http: HttpResponseHead | null;
}

export interface ComputeUsageStageOptions<Op extends UpstreamOp> {
  readonly name?: string;
  readonly createStreamAccumulator?: [UpstreamStreamEvent<Op>] extends [never]
    ? never
    : (context: ComputeUsageContext<Op>) => StreamUsageAccumulator<UpstreamStreamEvent<Op>>;
  readonly extractFromResult?: (
    result: UpstreamResult<Op>,
    context: ComputeUsageContext<Op>,
  ) => readonly UsageEntry[];
  readonly extractFromError?: (
    error: Extract<UpstreamOutcome<Op>, { readonly kind: 'error' }>['error'],
    context: ComputeUsageContext<Op>,
  ) => readonly UsageEntry[];
}

export const createComputeUsageStage = <Op extends UpstreamOp>(
  options: ComputeUsageStageOptions<Op>,
): Stage<GatewayOpRequest<Op>, GatewayOpResponse<Op>, GatewayServices> => {
  const space = defineGatewayOpSpace<Op>();
  const stageName = options.name ?? 'gateway:compute-usage';

  return space.defineStage({
    name: stageName,
    needs: {
      candidate: required,
      payload: required,
    },
    through: {
      response: {
        needs: {
          http: required,
          outcome: required,
          usageModelKey: optional,
        },
        consumes: ['usageModelKey'],
        provides: {
          outcome: required,
          usage: required,
        },
      },
    },
    execute: async (facts, scope) => {
      const answer = await scope.next(facts);
      const { usageModelKey, ...rest } = answer;
      const identity = telemetryIdentityForCandidate(facts.candidate, usageModelKey);
      const context: ComputeUsageContext<Op> = {
        candidate: facts.candidate,
        identity,
        payload: facts.payload,
        http: answer.http,
      };

      if (answer.outcome.kind === 'error') {
        const entries = options.extractFromError !== undefined
          ? options.extractFromError(answer.outcome.error, context)
          : [];
        const usage = scope.createFuture<readonly UsageEntry[]>(() => entries);
        return { ...rest, usage };
      }

      if (answer.outcome.kind === 'result') {
        // Runs synchronously before creating the Future so fail-loud
        // validation errors (such as `foldsExclusiveCacheTokens` RangeError)
        // propagate as stage panics rather than hiding behind a Future.
        const entries = options.extractFromResult !== undefined
          ? options.extractFromResult(answer.outcome.value, context)
          : [];
        const usage = scope.createFuture<readonly UsageEntry[]>(() => entries);
        return { ...rest, usage };
      }

      const createAccumulator = options.createStreamAccumulator as
        | ((ctx: ComputeUsageContext<Op>) => StreamUsageAccumulator<UpstreamStreamEvent<Op>>)
        | undefined;
      if (createAccumulator === undefined) {
        const usage = scope.createFuture<readonly UsageEntry[]>(() => []);
        return { ...rest, usage };
      }

      const accumulator = createAccumulator(context);
      let resolveUsage!: (entries: readonly UsageEntry[]) => void;
      let settled = false;
      const settleUsage = (entries: readonly UsageEntry[]): void => {
        if (settled) return;
        settled = true;
        resolveUsage(entries);
      };
      const usagePromise = new Promise<readonly UsageEntry[]>(resolve => {
        resolveUsage = resolve;
      });
      const usage = scope.createFuture<readonly UsageEntry[]>(usagePromise);

      const wrappedStream = transformStream(scope, answer.outcome.stream, (reader, producer) => (async function* () {
        let completedNormally = false;
        let sawNonAbortErr = false;
        let panicked = false;
        try {
          for await (const item of reader) {
            if (!item.ok) {
              const isAbortErr = item.error.kind === 'aborted'
                || (item.error.kind === 'transport' && item.error.error.kind === 'aborted');
              if (!isAbortErr && !producer.signal.aborted) sawNonAbortErr = true;
              yield item;
              return;
            }
            accumulator.observe(item.value);
            yield item;
          }
          completedNormally = true;
        } catch (error) {
          panicked = true;
          throw error;
        } finally {
          // Never reject the sibling Future to mirror a stream panic: the
          // stream itself is the authoritative panic channel, while usage
          // settles with whatever was already observed before failure/abort.
          try {
            const entries = accumulator.finish({
              completedNormally,
              aborted: !sawNonAbortErr && producer.signal.aborted,
              panicked,
            });
            settleUsage(entries);
          } catch (finishError) {
            settleUsage([]);
            if (!panicked) throw finishError;
          }
        }
      })());

      return {
        ...rest,
        outcome: streamOutcome(wrappedStream) as UpstreamOutcome<Op>,
        usage,
      };
    },
  });
};
