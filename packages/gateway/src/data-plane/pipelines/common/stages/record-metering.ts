import { persistPerformanceSample } from '../../../shared/telemetry/performance.ts';
import type { PerformanceOperation } from '../../../shared/telemetry/types.ts';
import type { GatewayModelCandidate } from '../../../upstreams/resolution.ts';
import {
  emitUsageEntries,
  performanceTelemetryForCandidate,
  recordScalarMetering,
  sumOutputTokens,
  telemetryIdentityForCandidate,
  type MeteringUsageContext,
  type MeteringUsageOptions,
  type StreamUsageAccumulator,
} from '../metering.ts';
import {
  gatewayCoreSpace,
  type GatewayCoreOpRequest,
  type GatewayCoreOpResponse,
  type GatewayServices,
  type UsageEntry,
} from '../space.ts';
import {
  isStream,
  ok,
  optional,
  required,
  transformStream,
  type Result,
  type StageScope,
  type Step,
  type Stream,
} from '@floway-dev/pipeline';
import {
  UPSTREAM_OP_SLUG,
  type HttpResponseHead,
  type ProtocolError,
  type UpstreamOp,
  type UpstreamProtocolResponse,
  type UpstreamRequestPayload,
  type UpstreamResult,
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

export const createRecordMeteringStage = <Op extends UpstreamOp>(
  op: Op,
  options: RecordMeteringStageOptions<Op>,
): Step<GatewayCoreOpRequest<Op>, GatewayCoreOpResponse<Op>, GatewayServices> => {
  const space = gatewayCoreSpace(op);
  const stageName = options.name ?? `gateway:${UPSTREAM_OP_SLUG[op]}:record-metering`;
  const usageOptions = options.usage;

  const executeMetering = async <
    TRest extends {
      readonly 'http.head': HttpResponseHead | null;
      readonly response: Result<UpstreamProtocolResponse<Op>, ProtocolError>;
    },
  >(
    req: { readonly candidate: GatewayModelCandidate; readonly payload: UpstreamRequestPayload<Op> },
    res: {
      readonly 'http.head': HttpResponseHead | null;
      readonly response: Result<UpstreamProtocolResponse<Op>, ProtocolError>;
      readonly usageModelKey?: string;
    },
    usageModelKey: string | undefined,
    rest: TRest,
    scope: StageScope<GatewayServices>,
    getUpstreamCallStartedAt: () => number | null,
    markFirstOutputToken: () => number,
    getFirstOutputTokenAt: () => number | null,
  ): Promise<Omit<TRest, 'response'> & { readonly response: Result<UpstreamProtocolResponse<Op>, ProtocolError> }> => {
    const telemetry = performanceTelemetryForCandidate(
      req.candidate,
      options.operation,
      scope.services,
    );
    const context: MeteringUsageContext<Op> = {
      candidate: req.candidate,
      identity: telemetryIdentityForCandidate(req.candidate, usageModelKey),
      payload: req.payload,
      head: res['http.head'],
    };

    const response = res.response;

    if (!response.ok) {
      const entries = usageOptions?.extractFromError !== undefined
        ? usageOptions.extractFromError(response.error, context)
        : [];
      recordScalarMetering(scope, {
        telemetry,
        response,
        entries,
        finishedAt: performance.now(),
      });
      return rest;
    }

    if (!isStream(response.value)) {
      // Runs synchronously so fail-loud validation errors (such as
      // `foldsExclusiveCacheTokens` RangeError) propagate as stage panics.
      const entries = usageOptions?.extractFromResult !== undefined
        ? usageOptions.extractFromResult(response.value as UpstreamResult<Op>, context)
        : [];
      recordScalarMetering(scope, {
        telemetry,
        response,
        entries,
        finishedAt: performance.now(),
      });
      return rest;
    }

    const stream = response.value as Stream<UpstreamStreamEvent<Op>, UpstreamStreamError>;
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

    const wrappedStream = transformStream(scope, stream, (reader, producer) => (async function* () {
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
      response: ok(wrappedStream as UpstreamProtocolResponse<Op>),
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
          'http.head': required,
          response: required,
        },
        provides: {
          response: required,
        },
      },
      execute: async (req, scope) => {
        let upstreamCallStartedAt: number | null = null;
        let firstOutputTokenAt: number | null = null;
        const res = await scope.services.withInferenceDialHook(
          () => {
            if (firstOutputTokenAt === null) upstreamCallStartedAt = performance.now();
          },
          () => scope.next(req),
        );
        return await executeMetering(
          req,
          res,
          undefined,
          res,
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
        'http.head': required,
        response: required,
        usageModelKey: optional,
      },
      consumes: ['usageModelKey'],
      provides: {
        response: required,
      },
    },
    execute: async (req, scope) => {
      let upstreamCallStartedAt: number | null = null;
      let firstOutputTokenAt: number | null = null;
      const res = await scope.services.withInferenceDialHook(
        () => {
          if (firstOutputTokenAt === null) upstreamCallStartedAt = performance.now();
        },
        () => scope.next(req),
      );
      const { usageModelKey, ...rest } = res;
      return await executeMetering(
        req,
        res,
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
