import type { GatewayCtx } from '../gateway-ctx.ts';
import { type ModelCandidate, type PerformanceOperation, type PerformanceTelemetryContext, type TelemetryModelIdentity } from '@floway-dev/upstream';

export const upstreamPerformanceContext = (
  ctx: GatewayCtx,
  candidate: ModelCandidate,
  operation: PerformanceOperation,
): PerformanceTelemetryContext => ({
  keyId: ctx.apiKeyId,
  model: candidate.model.id,
  upstream: candidate.upstream.upstreamId,
  operation,
  runtimeLocation: ctx.runtimeLocation,
});

// `model` is the public catalog id the candidate resolved under, before any
// per-upstream name prefix — the operator's `publicModelId` override when set,
// otherwise the id the upstream published. Usage and performance aggregates
// key on `model`, so a dashboard slice over it rolls up both the prefixed and
// the bare surface of the same model under one row.
export const telemetryModelIdentity = (candidate: ModelCandidate): TelemetryModelIdentity => ({
  model: candidate.model.id,
  upstream: candidate.upstream.upstreamId,
  pricing: candidate.model.pricing ?? null,
});
