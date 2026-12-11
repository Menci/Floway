import type { PerformanceOperation } from '../../../shared/telemetry/types.ts';
import {
  performanceTelemetry,
  recordScalarMetering,
  telemetryIdentity,
  wrapMeteredStream,
  type MeteringUsageContext,
  type MeteringUsageOptions,
  type StreamUsageAccumulator,
} from '../lib/metering.ts';
import type { GatewayServices, UsageEntry } from '../space.ts';
import {
  defineStep,
  isStream,
  optional,
  required,
  service,
  type Stream,
} from '@floway-dev/pipeline';
import {
  operationOk,
  PROTOCOL_OPS,
  type HttpResponseHead,
  type OperationStreamError,
  type ProtocolOp,
  type ProtocolOperationResult,
  type ProtocolOpMap,
  type ProtocolResponse,
  type ProtocolScalarResponse,
  type ProtocolStreamEvent,
  type UpstreamModel,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

// Unified metering, TTFT, and performance stage sitting at the upstream
// attempt boundary. Every non-aborted failure passing through this stage
// records an upstream attempt failure (`errorsNoOutput`), and
// `'outbound.http.dialStartedAt'` is consumed here solely to compute streaming
// TTFT.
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
        response: required<ProtocolOperationResult<Op>>(),
        'outbound.http.dialStartedAt': optional<number>(),
      },
      consumes: ['outbound.http.dialStartedAt'],
      provides: {
        response: required<ProtocolOperationResult<Op>>(),
      },
    },
    execute: async (req, scope) => {
      const res = await scope.next(req);
      const { 'outbound.http.dialStartedAt': dialStartedAt, ...rest } = res;
      const response = rest.response;

      const telemetry = performanceTelemetry(
        req.upstream,
        req.model,
        options.operation,
        scope.services,
      );

      if (!response.ok) {
        const errorHead = response.error.kind === 'aborted' ? null : (response.error.head ?? null);
        const context: MeteringUsageContext<Op, HttpResponseHead | null> = {
          upstream: req.upstream,
          model: req.model,
          identity: telemetryIdentity(req.upstream, req.model),
          payload: req.payload,
          head: errorHead,
        };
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

      const { head, body } = response.value;
      const context: MeteringUsageContext<Op> = {
        upstream: req.upstream,
        model: req.model,
        identity: telemetryIdentity(req.upstream, req.model),
        payload: req.payload,
        head,
      };

      if (!isStream(body)) {
        // Runs synchronously so fail-loud validation errors (such as
        // `foldsExclusiveCacheTokens` RangeError) propagate as stage panics.
        const extractFromResult = usageOptions?.extractFromResult as
          | ((result: ProtocolScalarResponse<Op>, ctx: MeteringUsageContext<Op>) => readonly UsageEntry[])
          | undefined;
        const entries = extractFromResult !== undefined
          ? extractFromResult(body as ProtocolScalarResponse<Op>, context)
          : [];
        recordScalarMetering(scope, {
          telemetry,
          response,
          entries,
          finishedAt: performance.now(),
        });
        return rest;
      }

      const stream = body as Stream<ProtocolStreamEvent<Op>, OperationStreamError>;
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

      const wrappedStream = wrapMeteredStream(scope, stream, {
        telemetry,
        dialStartedAt: dialStartedAt ?? null,
        isFirstOutputToken,
        isInBandError,
        accumulator,
      });

      return {
        ...rest,
        response: operationOk(head, wrappedStream as ProtocolResponse<Op>),
      };
    },
  });
};
