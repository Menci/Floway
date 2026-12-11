import type { TokenUsage } from '../../../../repo/types.ts';
import { mergeUsageQuantities } from '../../../../repo/usage-metrics.ts';
import { persistPerformanceSample } from '../../../shared/telemetry/performance.ts';
import type {
  PerformanceOperation,
  PerformanceTelemetryContext,
  TelemetryModelIdentity,
} from '../../../shared/telemetry/types.ts';
import {
  recordUsage,
  tokenUsageMeasurement,
} from '../../../shared/telemetry/usage.ts';
import type {
  GatewayServices,
  UsageEntry,
} from '../space.ts';
import {
  transformStream,
  type Result,
  type StageScope,
  type Stream,
} from '@floway-dev/pipeline';
import type {
  HttpResponseHead,
  OperationError,
  OperationStreamError,
  ProtocolOp,
  ProtocolOperationError,
  ProtocolOpMap,
  ProtocolScalarResponse,
  ProtocolStreamEvent,
  UpstreamModel,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

export const telemetryIdentity = (
  upstream: UpstreamSnapshot,
  model: UpstreamModel,
): TelemetryModelIdentity => ({
  model: model.id,
  upstream: upstream.id,
  pricing: model.pricing ?? null,
});

export const performanceTelemetry = (
  upstream: UpstreamSnapshot,
  model: UpstreamModel,
  operation: PerformanceOperation,
  services: Pick<GatewayServices, 'auth' | 'runtimeLocation'>,
): PerformanceTelemetryContext => ({
  keyId: services.auth.apiKey.id,
  model: model.id,
  upstream: upstream.id,
  operation,
  runtimeLocation: services.runtimeLocation,
});

export const usageEntryFromTokenUsage = (
  identity: TelemetryModelIdentity,
  usage: TokenUsage | null,
): UsageEntry => ({
  identity,
  ...tokenUsageMeasurement(usage),
});

export const requestOnlyUsageEntry = (identity: TelemetryModelIdentity): UsageEntry => ({
  identity,
  quantities: {},
});

export interface StreamUsageCompletionStatus {
  readonly completedNormally: boolean;
  readonly aborted: boolean;
  readonly panicked: boolean;
}

export interface StreamUsageAccumulator<TEvent> {
  observe(event: TEvent): void;
  finish(status: StreamUsageCompletionStatus): readonly UsageEntry[];
}

export type MeteringUsageContext<
  Op extends ProtocolOp,
  ExtraResponse extends Record<string, unknown> = Record<never, never>,
> = {
  readonly upstream: UpstreamSnapshot;
  readonly model: UpstreamModel;
  readonly identity: TelemetryModelIdentity;
  readonly payload: ProtocolOpMap[Op]['request']['payload'];
  readonly head: HttpResponseHead | null;
} & ExtraResponse;

export interface MeteringUsageOptions<
  Op extends ProtocolOp,
  ExtraResponse extends Record<string, unknown> = Record<never, never>,
> {
  readonly createStreamAccumulator?: [ProtocolStreamEvent<Op>] extends [never]
    ? never
    : (context: MeteringUsageContext<Op, ExtraResponse>) => StreamUsageAccumulator<ProtocolStreamEvent<Op>>;
  readonly extractFromResult?: [ProtocolScalarResponse<Op>] extends [never]
    ? never
    : (result: ProtocolScalarResponse<Op>, context: MeteringUsageContext<Op, ExtraResponse>) => readonly UsageEntry[];
  readonly extractFromError?: (
    error: ProtocolOperationError<Op>,
    context: MeteringUsageContext<Op, ExtraResponse>,
  ) => readonly UsageEntry[];
}

export interface ScalarMeteringRecord {
  readonly telemetry: PerformanceTelemetryContext;
  readonly response: Result<unknown, OperationError<unknown>>;
  readonly entries: readonly UsageEntry[];
  readonly finishedAt: number;
}

export const sumOutputTokens = (entries: readonly UsageEntry[]): number => {
  let total = 0;
  for (const entry of entries) {
    const raw = entry.quantities.output_tokens;
    if (raw !== undefined) total += Number(raw);
  }
  return total;
};

export const emitUsageEntries = (
  scope: Pick<StageScope<GatewayServices>, 'services' | 'detach'>,
  entries: readonly UsageEntry[],
): void => {
  if (entries.length === 0) return;
  const dump = scope.services.dump;
  if (dump !== null) {
    const last = entries.at(-1)!;
    const merged = mergeUsageQuantities(entries.map(entry => entry.quantities));
    dump.success(last.identity, Object.keys(merged).length > 0 ? merged : null);
  }
  const keyId = scope.services.auth.apiKey.id;
  scope.detach(async services => {
    for (const entry of entries) {
      await recordUsage(
        keyId,
        entry.identity,
        {
          quantities: entry.quantities,
          ...(entry.serviceTier !== undefined ? { serviceTier: entry.serviceTier } : {}),
        },
        services.gatewayRepo,
      );
    }
  });
};

export const recordScalarMetering = (
  scope: Pick<StageScope<GatewayServices>, 'services' | 'signal' | 'detach'>,
  record: ScalarMeteringRecord,
): void => {
  const { telemetry, response, entries, finishedAt } = record;
  emitUsageEntries(scope, entries);

  if (!response.ok) {
    // Every non-aborted failure passing through the upstream attempt boundary
    // records a failed attempt sample (`errorsNoOutput`).
    if (response.error.kind === 'aborted' || scope.signal.aborted) return;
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

export const wrapMeteredStream = <TEvent>(
  scope: StageScope<GatewayServices>,
  stream: Stream<TEvent, OperationStreamError>,
  options: {
    readonly telemetry: PerformanceTelemetryContext;
    readonly dialStartedAt: number | null;
    readonly isFirstOutputToken?: ((event: TEvent) => boolean) | undefined;
    readonly isInBandError?: ((event: TEvent) => boolean) | undefined;
    readonly accumulator: StreamUsageAccumulator<TEvent> | null;
  },
): Stream<TEvent, OperationStreamError> => {
  const {
    telemetry,
    dialStartedAt: upstreamCallStartedAt,
    isFirstOutputToken,
    isInBandError,
    accumulator,
  } = options;
  let firstOutputTokenAt: number | null = null;

  return transformStream(scope, stream, (reader, producer) => (async function* () {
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
        if (firstOutputTokenAt === null && isFirstOutputToken?.(item.value)) {
          firstOutputTokenAt = performance.now();
          ttftMs = upstreamCallStartedAt !== null
            ? Math.round(firstOutputTokenAt - upstreamCallStartedAt)
            : null;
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
      reader.discard();
      let entries: readonly UsageEntry[] = [];
      let hasUsageFinishError = false;
      let usageFinishError: unknown = null;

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
};
