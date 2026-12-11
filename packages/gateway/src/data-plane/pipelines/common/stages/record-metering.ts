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
  carryResources,
  defineStep,
  isStream,
  ok,
  optional,
  required,
  service,
  type OptionalSlot,
  type RequiredSlot,
  type Result,
  type Stream,
} from '@floway-dev/pipeline';
import {
  PROTOCOL_OPS,
  type HttpResponseHead,
  type HttpTransportFailure,
  type OperationStreamError,
  type ProtocolOp,
  type ProtocolOperationError,
  type ProtocolOpMap,
  type ProtocolResponse,
  type ProtocolScalarResponse,
  type ProtocolStreamEvent,
  type UpstreamModel,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

type ExtraResponseSlot = RequiredSlot<any> | OptionalSlot<any>;
type RecordMeteringExtraNeeds = { readonly [K: string]: ExtraResponseSlot };

type ExtraSlotValue<Slot> =
  Slot extends RequiredSlot<infer T>
    ? T
    : Slot extends OptionalSlot<infer T>
      ? T
      : never;

type PickExtraResponse<Extra extends RecordMeteringExtraNeeds> = {
  readonly [K in keyof Extra as Extra[K] extends RequiredSlot<any> ? K : never]: ExtraSlotValue<Extra[K]>;
} & {
  readonly [K in keyof Extra as Extra[K] extends OptionalSlot<any> ? K : never]?: ExtraSlotValue<Extra[K]>;
};

interface RecordMeteringBaseResponseNeeds<Op extends ProtocolOp> {
  readonly response: RequiredSlot<Result<ProtocolResponse<Op>, ProtocolOperationError<Op>>>;
  readonly 'outbound.http.head': RequiredSlot<Result<HttpResponseHead, HttpTransportFailure>>;
  readonly 'outbound.http.dialStartedAt': OptionalSlot<number>;
}

// Unified metering, TTFT, and performance stage sitting at the upstream
// attempt boundary. Every non-aborted failure passing through this stage
// records an upstream attempt failure (`errorsNoOutput`), and
// `'outbound.http.dialStartedAt'` is consumed here solely to compute streaming
// TTFT. Optional `responseNeeds`/`responseConsumes` bind protocol-private
// decoded usage slots so usage mapping stays inside `usage` callbacks.
export const createRecordMeteringStage = <
  Op extends ProtocolOp,
  const ExtraNeeds extends RecordMeteringExtraNeeds = Record<never, never>,
  const ExtraConsumes extends readonly (keyof ExtraNeeds & string)[] = readonly [],
>(
  op: Op,
  options: {
    readonly name?: string;
    readonly operation: PerformanceOperation;
    readonly responseNeeds?: ExtraNeeds;
    readonly responseConsumes?: ExtraConsumes;
    readonly isFirstOutputToken?: [ProtocolStreamEvent<Op>] extends [never]
      ? never
      : (event: ProtocolStreamEvent<Op>) => boolean;
    readonly isInBandError?: [ProtocolStreamEvent<Op>] extends [never]
      ? never
      : (event: ProtocolStreamEvent<Op>) => boolean;
    readonly usage?: MeteringUsageOptions<Op, PickExtraResponse<ExtraNeeds>>;
  },
) => {
  const stageName = options.name ?? `gateway:${PROTOCOL_OPS[op].slug}:record-metering`;
  const usageOptions = options.usage;
  const extraNeedKeys = options.responseNeeds === undefined ? [] : Object.keys(options.responseNeeds);
  const extraConsumes = options.responseConsumes ?? [];
  const responseNeeds = {
    response: required<Result<ProtocolResponse<Op>, ProtocolOperationError<Op>>>(),
    'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
    'outbound.http.dialStartedAt': optional<number>(),
    ...options.responseNeeds,
  } as RecordMeteringBaseResponseNeeds<Op> & ExtraNeeds;
  const responseConsumes = ['outbound.http.dialStartedAt', ...extraConsumes] as readonly [
    'outbound.http.dialStartedAt',
    ...ExtraConsumes,
  ];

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
      needs: responseNeeds,
      consumes: responseConsumes,
      provides: {
        response: required<Result<ProtocolResponse<Op>, ProtocolOperationError<Op>>>(),
      },
    },
    execute: async (req, scope) => {
      const res = await scope.next(req);
      const resRecord = res as Record<string, unknown>;
      const dialStartedAt = resRecord['outbound.http.dialStartedAt'] as number | undefined;
      const extraResponse: Record<string, unknown> = {};
      for (const key of extraNeedKeys) {
        if (Object.hasOwn(resRecord, key)) {
          extraResponse[key] = resRecord[key];
        }
      }
      const rest: Record<string, unknown> = { ...resRecord };
      for (const key of responseConsumes) {
        delete rest[key];
      }

      const response = rest.response as Result<ProtocolResponse<Op>, ProtocolOperationError<Op>>;
      const headResult = rest['outbound.http.head'] as Result<HttpResponseHead, HttpTransportFailure>;
      const head = headResult.ok ? headResult.value : null;

      const telemetry = performanceTelemetry(
        req.upstream,
        req.model,
        options.operation,
        scope.services,
      );
      const context = {
        upstream: req.upstream,
        model: req.model,
        identity: telemetryIdentity(req.upstream, req.model),
        payload: req.payload,
        head,
        ...extraResponse,
      } as MeteringUsageContext<Op, PickExtraResponse<ExtraNeeds>>;

      const finish = (value: Record<string, unknown>): never => value as never;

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
        return finish(rest);
      }

      const value = response.value;
      if (!isStream(value)) {
        // Runs synchronously so fail-loud validation errors (such as
        // `foldsExclusiveCacheTokens` RangeError) propagate as stage panics.
        const extractFromResult = usageOptions?.extractFromResult as
          | ((
            result: ProtocolScalarResponse<Op>,
            ctx: MeteringUsageContext<Op, PickExtraResponse<ExtraNeeds>>,
          ) => readonly UsageEntry[])
          | undefined;
        const entries = extractFromResult !== undefined
          ? extractFromResult(value as ProtocolScalarResponse<Op>, context)
          : [];
        recordScalarMetering(scope, {
          telemetry,
          response,
          entries,
          finishedAt: performance.now(),
        });
        return finish(rest);
      }

      const stream = value as Stream<ProtocolStreamEvent<Op>, OperationStreamError>;
      const isFirstOutputToken = options.isFirstOutputToken as
        | ((event: ProtocolStreamEvent<Op>) => boolean)
        | undefined;
      const isInBandError = options.isInBandError as
        | ((event: ProtocolStreamEvent<Op>) => boolean)
        | undefined;
      const createAccumulator = usageOptions?.createStreamAccumulator as
        | ((
          ctx: MeteringUsageContext<Op, PickExtraResponse<ExtraNeeds>>,
        ) => StreamUsageAccumulator<ProtocolStreamEvent<Op>>)
        | undefined;
      const accumulator = createAccumulator !== undefined ? createAccumulator(context) : null;

      const wrappedStream = wrapMeteredStream(scope, stream, {
        telemetry,
        dialStartedAt: dialStartedAt ?? null,
        isFirstOutputToken,
        isInBandError,
        accumulator,
      });

      return finish({
        ...rest,
        response: carryResources(ok(wrappedStream as ProtocolResponse<Op>), wrappedStream),
      });
    },
  });
};
