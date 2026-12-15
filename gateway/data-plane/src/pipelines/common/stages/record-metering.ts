import {
  performanceMetricsContext,
  recordScalarMetering,
  meteredIdentity,
  wrapMeteredStream,
  type MeteringStreamUsageContext,
  type MeteringUsageContext,
  type MeteringUsageOptions,
  type StreamUsageAccumulator,
} from '../lib/metering.ts';
import type { GatewayServices, UsageEntry } from '../space.ts';
import type { PerformanceOperation } from '@floway-dev/gateway-contracts';
import {
  defineStep,
  isStream,
  optional,
  required,
  service,
  type PickTypedSpec,
  type RequiredSlot,
  type Stream,
  type TypedKeySpec,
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

type RecordMeteringBaseNeeds<Op extends ProtocolOp> = {
  readonly upstream: RequiredSlot<UpstreamSnapshot>;
  readonly model: RequiredSlot<UpstreamModel>;
  readonly payload: RequiredSlot<ProtocolOpMap[Op]['request']['payload']>;
};

// Unified metering, TTFT, and performance stage sitting at the upstream
// attempt boundary. Every non-aborted failure passing through this stage
// records an upstream attempt failure (`errorsNoOutput`), and
// `'outbound.http.dialStartedAt'` is consumed here solely to compute streaming
// TTFT.
export const createRecordMeteringStage = <
  Op extends ProtocolOp,
  const ExtraNeeds extends TypedKeySpec = Record<never, never>,
>(
  op: Op,
  options: {
    readonly name?: string;
    readonly operation:
      | PerformanceOperation
      | ((request: PickTypedSpec<RecordMeteringBaseNeeds<Op> & ExtraNeeds>) => PerformanceOperation);
    readonly needs?: ExtraNeeds;
    readonly measureStreamingTiming?: [ProtocolStreamEvent<Op>] extends [never]
      ? never
      : (request: PickTypedSpec<RecordMeteringBaseNeeds<Op> & ExtraNeeds>) => boolean;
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
  const baseNeeds: RecordMeteringBaseNeeds<Op> = {
    upstream: required<UpstreamSnapshot>(),
    model: required<UpstreamModel>(),
    payload: required<ProtocolOpMap[Op]['request']['payload']>(),
  };
  const requestNeeds = (options.needs === undefined
    ? baseNeeds
    : { ...baseNeeds, ...options.needs }) as unknown as RecordMeteringBaseNeeds<Op> & ExtraNeeds;

  return defineStep({
    name: stageName,
    services: service<GatewayServices>(),
    request: {
      needs: requestNeeds,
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
      const { upstream, model, payload } = req as unknown as PickTypedSpec<RecordMeteringBaseNeeds<Op>>;
      const res = await scope.next(req);
      const { 'outbound.http.dialStartedAt': dialStartedAt, ...rest } = res;
      const response = rest.response;

      const typedReq = req as unknown as PickTypedSpec<RecordMeteringBaseNeeds<Op> & ExtraNeeds>;
      const operation = typeof options.operation === 'function'
        ? options.operation(typedReq)
        : options.operation;
      const metrics = performanceMetricsContext(
        upstream,
        model,
        operation,
        scope.services,
      );

      if (!response.ok) {
        const errorHead = response.error.kind === 'aborted' ? null : (response.error.head ?? null);
        const context: MeteringUsageContext<Op, HttpResponseHead | null> = {
          upstream,
          model,
          identity: meteredIdentity(upstream, model),
          payload,
          head: errorHead,
        };
        const entries = usageOptions?.extractFromError !== undefined
          ? usageOptions.extractFromError(response.error, context)
          : [];
        recordScalarMetering(scope, {
          metrics,
          response,
          entries,
          finishedAt: performance.now(),
        });
        return rest;
      }

      const { head, body } = response.value;
      const identity = meteredIdentity(upstream, model);

      if (!isStream(body)) {
        const context: MeteringUsageContext<Op> = {
          upstream,
          model,
          identity,
          payload,
          head,
        };
        // Runs synchronously so fail-loud validation errors (such as
        // `foldsExclusiveCacheTokens` RangeError) propagate as stage panics.
        const extractFromResult = usageOptions?.extractFromResult as
          | ((result: ProtocolScalarResponse<Op>, ctx: MeteringUsageContext<Op>) => readonly UsageEntry[])
          | undefined;
        const entries = extractFromResult !== undefined
          ? extractFromResult(body as ProtocolScalarResponse<Op>, context)
          : [];
        recordScalarMetering(scope, {
          metrics,
          response,
          entries,
          finishedAt: performance.now(),
        });
        return rest;
      }

      // Pass only non-payload metadata into the stream accumulator so `req.payload`
      // becomes eligible for GC as soon as this stage returns.
      const streamContext: MeteringStreamUsageContext = {
        upstream,
        model,
        identity,
        head,
      };
      const stream = body as Stream<ProtocolStreamEvent<Op>, OperationStreamError>;
      const measureStreamingTiming = options.measureStreamingTiming as
        | ((request: PickTypedSpec<RecordMeteringBaseNeeds<Op> & ExtraNeeds>) => boolean)
        | undefined;
      const recordTiming = measureStreamingTiming === undefined
        || measureStreamingTiming(typedReq);
      const isFirstOutputToken = options.isFirstOutputToken as
        | ((event: ProtocolStreamEvent<Op>) => boolean)
        | undefined;
      const isInBandError = options.isInBandError as
        | ((event: ProtocolStreamEvent<Op>) => boolean)
        | undefined;
      const createAccumulator = usageOptions?.createStreamAccumulator as
        | ((ctx: MeteringStreamUsageContext) => StreamUsageAccumulator<ProtocolStreamEvent<Op>>)
        | undefined;
      const accumulator = createAccumulator !== undefined ? createAccumulator(streamContext) : null;

      const wrappedStream = wrapMeteredStream(scope, stream, {
        metrics,
        dialStartedAt: recordTiming ? (dialStartedAt ?? null) : null,
        isFirstOutputToken: recordTiming ? isFirstOutputToken : undefined,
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
