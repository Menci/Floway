import type { TokenUsage } from '../../../../repo/types.ts';
import { persistPerformanceSample } from '../../../shared/telemetry/performance.ts';
import type {
  PerformanceOperation,
  PerformanceTelemetryContext,
  TelemetryModelIdentity,
} from '../../../shared/telemetry/types.ts';
import {
  recordUsage,
  requestOnlyUsageMeasurement,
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
  UpstreamOp,
  UpstreamOperationError,
  UpstreamOpMap,
  UpstreamResult,
  UpstreamSnapshot,
  UpstreamStreamEvent,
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

export const telemetryIdentity = (
  upstream: UpstreamSnapshot,
  model: UpstreamModel,
): TelemetryModelIdentity => ({
  model: model.id,
  upstream: upstream.id,
  modelKey: model.upstreamModelId,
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
  readonly upstream: UpstreamSnapshot;
  readonly model: UpstreamModel;
  readonly identity: TelemetryModelIdentity;
  readonly payload: UpstreamOpMap[Op]['request']['payload'];
  readonly head: HttpResponseHead | null;
}

export interface MeteringUsageOptions<Op extends UpstreamOp> {
  readonly createStreamAccumulator?: [UpstreamStreamEvent<Op>] extends [never]
    ? never
    : (context: MeteringUsageContext<Op>) => StreamUsageAccumulator<UpstreamStreamEvent<Op>>;
  readonly extractFromResult?: [UpstreamResult<Op>] extends [never]
    ? never
    : (result: UpstreamResult<Op>, context: MeteringUsageContext<Op>) => readonly UsageEntry[];
  readonly extractFromError?: (
    error: UpstreamOperationError<Op>,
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
