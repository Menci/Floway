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
  PROTOCOL_OPS,
  type HttpResponseHead,
  type HttpTransportFailure,
  type UpstreamModel,
  type ProtocolOp,
  type ProtocolOperationError,
  type ProtocolOpMap,
  type ProtocolResponse,
  type ProtocolScalarResponse,
  type UpstreamSnapshot,
  type OperationStreamError,
  type ProtocolStreamEvent,
} from '@floway-dev/upstream';

// Unified metering, TTFT, and performance stage sitting at the upstream
// attempt boundary. Every non-aborted failure passing through this stage
// records an upstream attempt failure (`errorsNoOutput`), and
// `'outbound.http.dialStartedAt'` is consumed here solely to compute streaming
// TTFT. Stream-tail observation runs in the same stage as `producer.detach(...)`
// persistence so completion data stays local to the stream wrapper;
// `isInBandError` classifies protocol error events delivered as `Ok` items, and
// usage accumulators return plain `UsageEntry[]` ready for persistence.
export const createRecordMeteringStage = <Op extends ProtocolOp>(
  op: Op,
  options: {
    readonly name?: string;
    readonly operation: PerformanceOperation;
    readonly isFirstOutputToken?: [ProtocolStreamEvent<Op>] extends [never]
      ? never
      : (event: ProtocolStreamEvent<Op>) => boolean;
    readonly isInBandError?: [ProtocolStreamEvent<Op>] extends [never]
      ? never
      : (event: ProtocolStreamEvent<Op>) => boolean;
    readonly usage?: MeteringUsageOptions<Op>;
  },
) => {
  const stageName = options.name ?? `gateway:${PROTOCOL_OPS[op].slug}:record-metering`;
  const usageOptions = options.usage;

  return defineStep({
    name: stageName,
    services: service<GatewayServices>(),
    request: {
      needs: {
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModel>(),
        payload: required<ProtocolOpMap[Op]['request']['payload']>(),
      },
    },
    response: {
      needs: {
        response: required<Result<ProtocolResponse<Op>, ProtocolOperationError<Op>>>(),
        'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
        'outbound.http.dialStartedAt': optional<number>(),
        usageEntries: optional<readonly UsageEntry[]>(),
      },
      consumes: ['outbound.http.dialStartedAt', 'usageEntries'],
      provides: {
        response: required<Result<ProtocolResponse<Op>, ProtocolOperationError<Op>>>(),
      },
    },
    execute: async (req, scope) => {
      const res = await scope.next(req);
      const { 'outbound.http.dialStartedAt': dialStartedAt, usageEntries, ...rest } = res;
      const response = rest.response;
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
          | ((result: ProtocolScalarResponse<Op>, ctx: MeteringUsageContext<Op>) => readonly UsageEntry[])
          | undefined;
        const entries = usageEntries
          ?? (extractFromResult !== undefined
            ? extractFromResult(value as ProtocolScalarResponse<Op>, context)
            : []);
        recordScalarMetering(scope, {
          telemetry,
          response,
          entries,
          finishedAt: performance.now(),
        });
        return rest;
      }

      const stream = value as Stream<ProtocolStreamEvent<Op>, OperationStreamError>;
      const isFirstOutputToken = options.isFirstOutputToken as
        | ((event: ProtocolStreamEvent<Op>) => boolean)
        | undefined;
      const isInBandError = options.isInBandError as
        | ((event: ProtocolStreamEvent<Op>) => boolean)
        | undefined;
      const createAccumulator = usageOptions?.createStreamAccumulator as
        | ((ctx: MeteringUsageContext<Op>) => StreamUsageAccumulator<ProtocolStreamEvent<Op>>)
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
        response: carryResources(ok(wrappedStream as ProtocolResponse<Op>), wrappedStream),
      };
    },
  });
};
