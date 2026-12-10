import { persistPerformanceSample } from '../../../shared/telemetry/performance.ts';
import type { PerformanceOperation } from '../../../shared/telemetry/types.ts';
import {
  emitUsageEntries,
  performanceTelemetry,
  recordScalarMetering,
  sumOutputTokens,
  telemetryIdentity,
  type MeteringUsageContext,
  type MeteringUsageOptions,
  type StreamUsageAccumulator,
} from '../lib/metering.ts';
import type {
  GatewayServices,
  UsageEntry,
} from '../space.ts';
import {
  carryResources,
  defineStep,
  isStream,
  ok,
  optional,
  required,
  service,
  transformStream,
  type Result,
  type Stream,
} from '@floway-dev/pipeline';
import {
  UPSTREAM_OPS,
  type HttpResponseHead,
  type HttpTransportFailure,
  type UpstreamModel,
  type UpstreamOp,
  type UpstreamOperationError,
  type UpstreamOpMap,
  type UpstreamProtocolResponse,
  type UpstreamResult,
  type UpstreamSnapshot,
  type UpstreamStreamError,
  type UpstreamStreamEvent,
} from '@floway-dev/upstream';

export interface RecordMeteringStageOptions<Op extends UpstreamOp> {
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

// Unified metering, TTFT, and performance stage. Stream-tail observation runs
// in the same stage as `producer.detach(...)` persistence so completion data
// stays local to the stream wrapper; `isInBandError` classifies protocol error
// events delivered as `Ok` items, and usage accumulators return plain
// `UsageEntry[]` ready for persistence.
export const createRecordMeteringStage = <Op extends UpstreamOp>(
  op: Op,
  options: RecordMeteringStageOptions<Op>,
) => {
  const stageName = options.name ?? `gateway:${UPSTREAM_OPS[op].slug}:record-metering`;
  const usageOptions = options.usage;

  return defineStep({
    name: stageName,
    services: service<GatewayServices>(),
    request: {
      needs: {
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModel>(),
        payload: required<UpstreamOpMap[Op]['request']['payload']>(),
      },
    },
    response: {
      needs: {
        response: required<Result<UpstreamProtocolResponse<Op>, UpstreamOperationError<Op>>>(),
        'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
        'outbound.http.dialStartedAt': optional<number>(),
        usageEntries: optional<readonly UsageEntry[]>(),
      },
      consumes: ['usageEntries'],
      provides: {
        response: required<Result<UpstreamProtocolResponse<Op>, UpstreamOperationError<Op>>>(),
      },
    },
    execute: async (req, scope) => {
      const res = await scope.next(req);
      const { usageEntries, ...rest } = res;
      const response = rest.response;
      const dialStartedAt = rest['outbound.http.dialStartedAt'];
      const head = rest['outbound.http.head'].ok ? rest['outbound.http.head'].value : null;

      const telemetry = performanceTelemetry(
        req.upstream,
        req.model,
        options.operation,
        scope.services,
      );
      const context: MeteringUsageContext<Op> = {
        upstream: req.upstream,
        model: req.model,
        identity: telemetryIdentity(req.upstream, req.model),
        payload: req.payload,
        head,
      };

      if (!response.ok) {
        const entries = usageEntries
          ?? (usageOptions?.extractFromError !== undefined
            ? usageOptions.extractFromError(response.error, context)
            : []);
        recordScalarMetering(scope, {
          telemetry,
          response,
          dialStartedAt,
          entries,
          finishedAt: performance.now(),
        });
        return rest;
      }

      const value = response.value;
      if (!isStream(value)) {
        // Runs synchronously so fail-loud validation errors (such as
        // `foldsExclusiveCacheTokens` RangeError) propagate as stage panics.
        const extractFromResult = usageOptions?.extractFromResult as
          | ((result: UpstreamResult<Op>, ctx: MeteringUsageContext<Op>) => readonly UsageEntry[])
          | undefined;
        const entries = usageEntries
          ?? (extractFromResult !== undefined
            ? extractFromResult(value as UpstreamResult<Op>, context)
            : []);
        recordScalarMetering(scope, {
          telemetry,
          response,
          dialStartedAt,
          entries,
          finishedAt: performance.now(),
        });
        return rest;
      }

      const stream = value as Stream<UpstreamStreamEvent<Op>, UpstreamStreamError>;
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

      const upstreamCallStartedAt = dialStartedAt ?? null;
      let firstOutputTokenAt: number | null = null;

      const wrappedStream = transformStream(scope, stream, (reader, producer) => (async function* () {
        const settleDumpMeta = (): void => {
          resolveDumpMeta?.();
          resolveDumpMeta = null;
        };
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
            if (firstOutputTokenAt === null) {
              producer.services.dump?.setTtftMs(null);
            }
          } finally {
            settleDumpMeta();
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

      return {
        ...rest,
        response: carryResources(ok(wrappedStream as UpstreamProtocolResponse<Op>), wrappedStream),
      };
    },
  });
};
