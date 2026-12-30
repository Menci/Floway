import { persistPerformanceSample } from '../../../shared/metering/performance.ts';
import {
  recordUsage,
  tokenUsageMeasurement,
} from '../../../shared/metering/usage.ts';
import type {
  GatewayServices,
  UsageEntry,
} from '../space.ts';
import { isAbortedOperationStreamError } from './errors.ts';
import {
  mergeUsageQuantities,
  type PerformanceOperation,
  type PerformanceMetricsContext,
  type MeteredModelIdentity,
  type TokenUsage,
} from '@floway-dev/gateway-contracts';
import {
  createStream,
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

export const meteredIdentity = (
  upstream: UpstreamSnapshot,
  model: UpstreamModel,
): MeteredModelIdentity => ({
  model: model.id,
  upstream: upstream.id,
  pricing: model.pricing ?? null,
});

export const performanceMetricsContext = (
  upstream: UpstreamSnapshot,
  model: UpstreamModel,
  operation: PerformanceOperation,
  services: Pick<GatewayServices, 'auth' | 'runtimeLocation'>,
): PerformanceMetricsContext => ({
  keyId: services.auth.apiKey.id,
  model: model.id,
  upstream: upstream.id,
  operation,
  runtimeLocation: services.runtimeLocation,
});

export const usageEntryFromTokenUsage = (
  identity: MeteredModelIdentity,
  usage: TokenUsage | null,
): UsageEntry => ({
  identity,
  ...tokenUsageMeasurement(usage),
});

export const requestOnlyUsageEntry = (identity: MeteredModelIdentity): UsageEntry => ({
  identity,
  quantities: {},
});

interface StreamUsageCompletionStatus {
  readonly completedNormally: boolean;
  readonly aborted: boolean;
  readonly panicked: boolean;
}

export interface StreamUsageAccumulator<TEvent> {
  observe(event: TEvent): void;
  finish(status: StreamUsageCompletionStatus): readonly UsageEntry[];
}

export interface MeteringUsageContext<
  Op extends ProtocolOp,
  THead extends HttpResponseHead | null = HttpResponseHead,
> {
  readonly upstream: UpstreamSnapshot;
  readonly model: UpstreamModel;
  readonly identity: MeteredModelIdentity;
  readonly payload: ProtocolOpMap[Op]['request']['payload'];
  readonly head: THead;
}

// Streaming accumulators receive only metadata and response head (omitting
// `payload`) so long-lived stream closures release request payloads for GC.
export type MeteringStreamUsageContext<
  THead extends HttpResponseHead | null = HttpResponseHead,
> = {
  readonly upstream: UpstreamSnapshot;
  readonly model: UpstreamModel;
  readonly identity: MeteredModelIdentity;
  readonly head: THead;
};

export interface MeteringUsageOptions<Op extends ProtocolOp> {
  readonly createStreamAccumulator?: [ProtocolStreamEvent<Op>] extends [never]
    ? never
    : (context: MeteringStreamUsageContext) => StreamUsageAccumulator<ProtocolStreamEvent<Op>>;
  readonly extractFromResult?: [ProtocolScalarResponse<Op>] extends [never]
    ? never
    : (result: ProtocolScalarResponse<Op>, context: MeteringUsageContext<Op>) => readonly UsageEntry[];
  readonly extractFromError?: (
    error: ProtocolOperationError<Op>,
    context: MeteringUsageContext<Op, HttpResponseHead | null>,
  ) => readonly UsageEntry[];
}

const sumOutputTokens = (entries: readonly UsageEntry[]): number => {
  let total = 0;
  for (const entry of entries) {
    const raw = entry.quantities.output_tokens;
    if (raw !== undefined) total += Number(raw);
  }
  return total;
};

export const emitUsageEntries = async (
  scope: Pick<StageScope<GatewayServices>, 'services' | 'detach'>,
  entries: readonly UsageEntry[],
): Promise<void> => {
  if (entries.length === 0) return;
  const dump = scope.services.dump;
  if (dump !== null) {
    const last = entries.at(-1)!;
    const merged = mergeUsageQuantities(entries.map(entry => entry.quantities));
    dump.success(last.identity, Object.keys(merged).length > 0 ? merged : null);
  }
  const { auth, gatewayRepo } = scope.services;
  for (const entry of entries) {
    await recordUsage(
      {
        apiKeyId: auth.apiKey.id,
        userId: auth.user.id,
        backgroundScheduler: work => scope.detach(async () => { await work; }),
      },
      entry.identity,
      entry,
      gatewayRepo,
    );
  }
};

export const recordScalarMetering = async (
  scope: Pick<StageScope<GatewayServices>, 'services' | 'signal' | 'detach'>,
  record: {
    readonly metrics: PerformanceMetricsContext;
    readonly response: Result<unknown, OperationError<unknown>>;
    readonly entries: readonly UsageEntry[];
    readonly finishedAt: number;
  },
): Promise<void> => {
  const { metrics, response, entries, finishedAt } = record;
  await emitUsageEntries(scope, entries);

  if (!response.ok) {
    // Every non-aborted failure passing through the upstream attempt boundary
    // records a failed attempt sample (`errorsNoOutput`).
    if (response.error.kind === 'aborted' || scope.signal.aborted) return;
    scope.services.dump?.setTtftMs(null);
    scope.detach(async services => {
      await persistPerformanceSample(services.gatewayRepo, {
        metrics,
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
      metrics,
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
    readonly metrics: PerformanceMetricsContext;
    readonly dialStartedAt: number | null;
    readonly isFirstOutputToken?: ((event: TEvent) => boolean) | undefined;
    readonly isInBandError?: ((event: TEvent) => boolean) | undefined;
    readonly accumulator: StreamUsageAccumulator<TEvent> | null;
  },
): Stream<TEvent, OperationStreamError> => {
  const {
    metrics,
    dialStartedAt: upstreamCallStartedAt,
    isFirstOutputToken,
    isInBandError,
    accumulator,
  } = options;
  let firstOutputTokenAt: number | null = null;

  return createStream(scope, producer => (async function* () {
    const reader = producer.open(stream);
    let sawInBandError = false;
    let panicked = false;
    let settled = false;
    let ttftMs: number | null = null;

    const settle = async (outcome: {
      readonly completedNormally: boolean;
      readonly aborted: boolean;
      readonly panicked: boolean;
      readonly recordPerformance: boolean;
      readonly failed: boolean;
    }): Promise<void> => {
      if (settled) return;
      settled = true;

      let entries: readonly UsageEntry[] = [];
      let hasUsageFinishError = false;
      let usageFinishError: unknown = null;

      if (accumulator !== null) {
        try {
          entries = accumulator.finish({
            completedNormally: outcome.completedNormally,
            aborted: outcome.aborted,
            panicked: outcome.panicked,
          });
        } catch (finishError) {
          hasUsageFinishError = true;
          usageFinishError = finishError;
        }
        await emitUsageEntries(producer, entries);
      }
      if (firstOutputTokenAt === null) {
        producer.services.dump?.setTtftMs(null);
      }

      if (!outcome.panicked && outcome.recordPerformance) {
        const finishedAt = performance.now();
        const recordedTtftMs = ttftMs;
        const recordedFirstOutputTokenAt = firstOutputTokenAt;
        const outputTokens = sumOutputTokens(entries);
        producer.detach(async services => {
          await persistPerformanceSample(services.gatewayRepo, {
            metrics,
            failed: outcome.failed,
            ttftMs: recordedTtftMs,
            firstOutputTokenAt: recordedFirstOutputTokenAt,
            outputTokens,
            requestFinishedAt: finishedAt,
          });
        });
      }

      if (hasUsageFinishError && !outcome.panicked) {
        throw usageFinishError;
      }
    };

    try {
      for await (const item of reader) {
        if (!item.ok) {
          const aborted = isAbortedOperationStreamError(item.error) || producer.signal.aborted;
          // Settle synchronously BEFORE yielding terminal Err so downstream
          // `cancel(call)` / `reader.discard()` never races settlement.
          await settle({
            completedNormally: false,
            aborted,
            panicked: false,
            recordPerformance: !aborted,
            failed: true,
          });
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
          if (producer.services.attemptRetention?.foregroundAborted) {
            producer.services.dump?.failed('Upstream SSE reported an error');
          }
        }
        accumulator?.observe(item.value);
        yield item;
      }
      // Abort-first three-state rule, State 1: normal EOF settles before
      // exiting even if `producer.signal.aborted` flipped concurrently.
      await settle({
        completedNormally: true,
        aborted: false,
        panicked: false,
        recordPerformance: true,
        failed: sawInBandError,
      });
    } catch (error) {
      panicked = true;
      throw error;
    } finally {
      reader.discard();
      if (!settled) {
        // State 2: aborted before settlement -> exclude from performance;
        // State 3: non-aborted premature exit -> record error.
        const aborted = producer.signal.aborted;
        await settle({
          completedNormally: false,
          aborted,
          panicked,
          recordPerformance: !aborted,
          failed: true,
        });
      }
    }
  })(), { moveResources: [stream] });
};
