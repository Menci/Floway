import {
  defineGatewayOpSpace,
  type GatewayOpRequest,
  type GatewayOpResponse,
  type GatewayServices,
  type UsageEntry,
} from './space.ts';
import type { TokenUsage } from '../../../repo/types.ts';
import { persistPerformanceSample } from '../../shared/telemetry/performance.ts';
import {
  recordUsage,
  requestOnlyUsageMeasurement,
  tokenUsageMeasurement,
} from '../../shared/telemetry/usage.ts';
import type { GatewayModelCandidate } from '../../upstreams/resolution.ts';
import {
  optional,
  required,
  transformStream,
  type StageScope,
  type Step,
} from '@floway-dev/pipeline';
import {
  streamOutcome,
  type HttpResponseHead,
  type PerformanceOperation,
  type PerformanceTelemetryContext,
  type ProtocolError,
  type TelemetryModelIdentity,
  type UpstreamErrorOutcome,
  type UpstreamOp,
  type UpstreamOutcome,
  type UpstreamRequestPayload,
  type UpstreamResult,
  type UpstreamResultOutcome,
  type UpstreamStreamEvent,
  type UpstreamStreamOutcome,
} from '@floway-dev/upstream';

const NUMERIC_TOKEN_KEYS = [
  'input',
  'input_cache_read',
  'input_cache_write',
  'input_cache_write_1h',
  'input_image',
  'output',
  'output_image',
] as const satisfies readonly Exclude<keyof TokenUsage, 'tier'>[];

export const telemetryIdentityForCandidate = (
  candidate: GatewayModelCandidate,
  usageModelKey?: string,
): TelemetryModelIdentity => ({
  model: candidate.model.id,
  upstream: candidate.upstream.id,
  modelKey: usageModelKey ?? candidate.model.upstreamModelId,
  pricing: candidate.model.pricing ?? null,
});

export const performanceTelemetryForCandidate = (
  candidate: GatewayModelCandidate,
  operation: PerformanceOperation,
  services: Pick<GatewayServices, 'auth' | 'runtimeLocation'>,
): PerformanceTelemetryContext => ({
  keyId: services.auth.apiKey.id,
  model: candidate.model.id,
  upstream: candidate.upstream.id,
  operation,
  runtimeLocation: services.runtimeLocation,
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

export interface MeteringUsageContext<Op extends UpstreamOp> {
  readonly candidate: GatewayModelCandidate;
  readonly identity: TelemetryModelIdentity;
  readonly payload: UpstreamRequestPayload<Op>;
  readonly http: HttpResponseHead | null;
}

export interface MeteringUsageOptions<Op extends UpstreamOp> {
  readonly createStreamAccumulator?: [UpstreamStreamEvent<Op>] extends [never]
    ? never
    : (context: MeteringUsageContext<Op>) => StreamUsageAccumulator<UpstreamStreamEvent<Op>>;
  readonly extractFromResult?: (
    result: UpstreamResult<Op>,
    context: MeteringUsageContext<Op>,
  ) => readonly UsageEntry[];
  readonly extractFromError?: (
    error: ProtocolError,
    context: MeteringUsageContext<Op>,
  ) => readonly UsageEntry[];
}

export interface MeteringStageOptions<Op extends UpstreamOp> {
  readonly name?: string;
  readonly operation: PerformanceOperation;
  readonly isFirstOutputToken?: [UpstreamStreamEvent<Op>] extends [never]
    ? never
    : (event: UpstreamStreamEvent<Op>) => boolean;
  readonly isInBandError?: [UpstreamStreamEvent<Op>] extends [never]
    ? never
    : (event: UpstreamStreamEvent<Op>) => boolean;
  readonly usage?: MeteringUsageOptions<Op>;
}

export interface ScalarMeteringRecord {
  readonly telemetry: PerformanceTelemetryContext;
  readonly outcome: { readonly kind: 'error'; readonly error: ProtocolError } | { readonly kind: 'result' };
  readonly entries: readonly UsageEntry[];
  readonly finishedAt: number;
}

const mergeDumpTokenUsages = (entries: readonly UsageEntry[]): TokenUsage | null => {
  let sawAny = false;
  const totals: TokenUsage = {};
  for (const entry of entries) {
    const tokenUsage = entry.dumpTokenUsage;
    if (tokenUsage === null) continue;
    sawAny = true;
    for (const key of NUMERIC_TOKEN_KEYS) {
      const value = tokenUsage[key];
      if (value !== undefined) {
        totals[key] = (totals[key] ?? 0) + value;
      }
    }
    if (tokenUsage.tier !== undefined) {
      totals.tier = tokenUsage.tier;
    }
  }
  return sawAny ? totals : null;
};

const sumOutputTokens = (entries: readonly UsageEntry[]): number => {
  let total = 0;
  for (const entry of entries) {
    const raw = entry.quantities.output_tokens;
    if (raw !== undefined) total += Number(raw);
  }
  return total;
};

const emitUsageEntries = (
  scope: Pick<StageScope<GatewayServices>, 'services' | 'detach'>,
  entries: readonly UsageEntry[],
): void => {
  if (entries.length === 0) return;
  const dump = scope.services.dump;
  if (dump !== null) {
    const last = entries.at(-1)!;
    dump.success(last.identity, mergeDumpTokenUsages(entries));
  }
  const keyId = scope.services.auth.apiKey.id;
  scope.detach(async services => {
    for (const entry of entries) {
      await recordUsage(
        keyId,
        entry.identity,
        entry.quantities,
        entry.pricingFacts,
        services.gatewayRepo,
      );
    }
  });
};

export const recordScalarMetering = (
  scope: Pick<StageScope<GatewayServices>, 'services' | 'signal' | 'detach'>,
  record: ScalarMeteringRecord,
): void => {
  const { telemetry, outcome, entries, finishedAt } = record;
  emitUsageEntries(scope, entries);

  if (outcome.kind === 'error') {
    // Local errors and aborted calls are excluded from performance recording.
    if (outcome.error.source === 'local' || scope.signal.aborted) return;
    scope.services.dump?.setTtftMs(null);
    scope.detach(async services => {
      await persistPerformanceSample(services.gatewayRepo, {
        telemetry,
        failed: true,
        ttftMs: null,
        firstOutputTokenAt: null,
        outputTokens: 0,
        requestFinishedAt: finishedAt,
      });
    });
    return;
  }

  scope.services.dump?.setTtftMs(null);
  const outputTokens = sumOutputTokens(entries);
  scope.detach(async services => {
    await persistPerformanceSample(services.gatewayRepo, {
      telemetry,
      failed: false,
      ttftMs: null,
      firstOutputTokenAt: null,
      outputTokens,
      requestFinishedAt: finishedAt,
    });
  });
};

export const createMeteringStage = <Op extends UpstreamOp>(
  options: MeteringStageOptions<Op>,
): Step<GatewayOpRequest<Op>, GatewayOpResponse<Op>, GatewayServices> => {
  const space = defineGatewayOpSpace<Op>();
  const stageName = options.name ?? `gateway:metering:${options.operation}`;
  const usageOptions = options.usage;

  const executeMetering = async <
    TRest extends { readonly http: HttpResponseHead | null; readonly outcome: UpstreamOutcome<Op> },
  >(
    facts: { readonly candidate: GatewayModelCandidate; readonly payload: UpstreamRequestPayload<Op> },
    answer: {
      readonly http: HttpResponseHead | null;
      readonly outcome: UpstreamOutcome<Op>;
      readonly usageModelKey?: string;
    },
    usageModelKey: string | undefined,
    rest: TRest,
    scope: StageScope<GatewayServices>,
    getUpstreamCallStartedAt: () => number | null,
    markFirstOutputToken: () => number,
    getFirstOutputTokenAt: () => number | null,
  ): Promise<Omit<TRest, 'outcome'> & { readonly outcome: UpstreamOutcome<Op> }> => {
    const telemetry = performanceTelemetryForCandidate(
      facts.candidate,
      options.operation,
      scope.services,
    );
    const context: MeteringUsageContext<Op> = {
      candidate: facts.candidate,
      identity: telemetryIdentityForCandidate(facts.candidate, usageModelKey),
      payload: facts.payload,
      http: answer.http,
    };

    const outcome = answer.outcome as
      | UpstreamStreamOutcome<UpstreamStreamEvent<Op>>
      | UpstreamResultOutcome<UpstreamResult<Op>>
      | UpstreamErrorOutcome;

    if (outcome.kind === 'error') {
      const entries = usageOptions?.extractFromError !== undefined
        ? usageOptions.extractFromError(outcome.error, context)
        : [];
      recordScalarMetering(scope, {
        telemetry,
        outcome,
        entries,
        finishedAt: performance.now(),
      });
      return rest;
    }

    if (outcome.kind === 'result') {
      // Runs synchronously so fail-loud validation errors (such as
      // `foldsExclusiveCacheTokens` RangeError) propagate as stage panics.
      const entries = usageOptions?.extractFromResult !== undefined
        ? usageOptions.extractFromResult(outcome.value, context)
        : [];
      recordScalarMetering(scope, {
        telemetry,
        outcome,
        entries,
        finishedAt: performance.now(),
      });
      return rest;
    }

    const isFirstOutputToken = options.isFirstOutputToken as
      | ((event: UpstreamStreamEvent<Op>) => boolean)
      | undefined;
    const isInBandError = options.isInBandError as
      | ((event: UpstreamStreamEvent<Op>) => boolean)
      | undefined;
    const createAccumulator = usageOptions?.createStreamAccumulator as
      | ((ctx: MeteringUsageContext<Op>) => StreamUsageAccumulator<UpstreamStreamEvent<Op>>)
      | undefined;
    const accumulator = createAccumulator !== undefined ? createAccumulator(context) : null;

    const dump = scope.services.dump;
    let resolveDumpMeta: (() => void) | null = null;
    if (dump !== null) {
      dump.trackMetadata(new Promise<void>(resolve => {
        resolveDumpMeta = resolve;
      }));
    }

    const wrappedStream = transformStream(scope, outcome.stream, (reader, producer) => (async function* () {
      let reachedNativeDone = false;
      let sawErr = false;
      let sawNonAbortErr = false;
      let sawInBandError = false;
      let panicked = false;
      let ttftMs: number | null = null;

      try {
        for await (const item of reader) {
          if (!item.ok) {
            sawErr = true;
            const isAbortErr = item.error.kind === 'aborted'
              || (item.error.kind === 'transport' && item.error.error.kind === 'aborted');
            if (!isAbortErr && !producer.signal.aborted) sawNonAbortErr = true;
            yield item;
            return;
          }
          if (getFirstOutputTokenAt() === null && isFirstOutputToken?.(item.value)) {
            const firstAt = markFirstOutputToken();
            const startedAt = getUpstreamCallStartedAt();
            ttftMs = startedAt !== null ? Math.round(firstAt - startedAt) : null;
            producer.services.dump?.setTtftMs(ttftMs);
          }
          if (isInBandError?.(item.value)) {
            sawInBandError = true;
          }
          accumulator?.observe(item.value);
          yield item;
        }
        reachedNativeDone = true;
      } catch (error) {
        panicked = true;
        throw error;
      } finally {
        let entries: readonly UsageEntry[] = [];
        let hasUsageFinishError = false;
        let usageFinishError: unknown = null;

        try {
          if (accumulator !== null) {
            try {
              entries = accumulator.finish({
                completedNormally: reachedNativeDone,
                aborted: !sawNonAbortErr && producer.signal.aborted,
                panicked,
              });
            } catch (finishError) {
              hasUsageFinishError = true;
              usageFinishError = finishError;
            }
            emitUsageEntries(producer, entries);
          }
          if (getFirstOutputTokenAt() === null) {
            producer.services.dump?.setTtftMs(null);
          }
        } finally {
          resolveDumpMeta?.();
          resolveDumpMeta = null;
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
            const recordedFirstOutputTokenAt = getFirstOutputTokenAt();
            const outputTokens = sumOutputTokens(entries);
            producer.detach(async services => {
              await persistPerformanceSample(services.gatewayRepo, {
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

        if (hasUsageFinishError && !panicked) {
          throw usageFinishError;
        }
      }
    })());

    return {
      ...rest,
      outcome: streamOutcome(wrappedStream) as UpstreamOutcome<Op>,
    };
  };

  if (usageOptions === undefined) {
    return space.stage.step({
      name: stageName,
      request: {
        needs: {
          candidate: required,
          payload: required,
        },
      },
      response: {
        needs: {
          http: required,
          outcome: required,
        },
        provides: {
          outcome: required,
        },
      },
      execute: async (facts, scope) => {
        let upstreamCallStartedAt: number | null = null;
        let firstOutputTokenAt: number | null = null;
        const answer = await scope.services.withInferenceDialHook(
          () => {
            if (firstOutputTokenAt === null) upstreamCallStartedAt = performance.now();
          },
          () => scope.next(facts),
        );
        return await executeMetering(
          facts,
          answer,
          undefined,
          answer,
          scope,
          () => upstreamCallStartedAt,
          () => {
            firstOutputTokenAt = performance.now();
            return firstOutputTokenAt;
          },
          () => firstOutputTokenAt,
        );
      },
    });
  }

  return space.stage.step({
    name: stageName,
    request: {
      needs: {
        candidate: required,
        payload: required,
      },
    },
    response: {
      needs: {
        http: required,
        outcome: required,
        usageModelKey: optional,
      },
      consumes: ['usageModelKey'],
      provides: {
        outcome: required,
      },
    },
    execute: async (facts, scope) => {
      let upstreamCallStartedAt: number | null = null;
      let firstOutputTokenAt: number | null = null;
      const answer = await scope.services.withInferenceDialHook(
        () => {
          if (firstOutputTokenAt === null) upstreamCallStartedAt = performance.now();
        },
        () => scope.next(facts),
      );
      const { usageModelKey, ...rest } = answer;
      return await executeMetering(
        facts,
        answer,
        usageModelKey,
        rest,
        scope,
        () => upstreamCallStartedAt,
        () => {
          firstOutputTokenAt = performance.now();
          return firstOutputTokenAt;
        },
        () => firstOutputTokenAt,
      );
    },
  });
};
