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
import type { Result, StageScope } from '@floway-dev/pipeline';
import type {
  HttpResponseHead,
  OperationError,
  UpstreamModel,
  ProtocolOp,
  ProtocolOperationError,
  ProtocolOpMap,
  ProtocolScalarResponse,
  UpstreamSnapshot,
  ProtocolStreamEvent,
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

export interface MeteringUsageContext<Op extends ProtocolOp> {
  readonly upstream: UpstreamSnapshot;
  readonly model: UpstreamModel;
  readonly identity: TelemetryModelIdentity;
  readonly payload: ProtocolOpMap[Op]['request']['payload'];
  readonly head: HttpResponseHead | null;
}

export interface MeteringUsageOptions<Op extends ProtocolOp> {
  readonly createStreamAccumulator?: [ProtocolStreamEvent<Op>] extends [never]
    ? never
    : (context: MeteringUsageContext<Op>) => StreamUsageAccumulator<ProtocolStreamEvent<Op>>;
  readonly extractFromResult?: [ProtocolScalarResponse<Op>] extends [never]
    ? never
    : (result: ProtocolScalarResponse<Op>, context: MeteringUsageContext<Op>) => readonly UsageEntry[];
  readonly extractFromError?: (
    error: ProtocolOperationError<Op>,
    context: MeteringUsageContext<Op>,
  ) => readonly UsageEntry[];
}

export interface ScalarMeteringRecord {
  readonly telemetry: PerformanceTelemetryContext;
  readonly response: Result<unknown, OperationError<unknown>>;
  readonly dialStartedAt: number | undefined;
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
  const { telemetry, response, dialStartedAt, entries, finishedAt } = record;
  emitUsageEntries(scope, entries);

  if (!response.ok) {
    // Only dialed remote attempts record performance failure samples; pre-dial
    // rejections and aborted calls are excluded.
    if (dialStartedAt === undefined || response.error.kind === 'aborted' || scope.signal.aborted) return;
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
