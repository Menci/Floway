import { recordPerformance, type PerformanceTelemetryContext } from './performance.ts';
import { recordBillableTurns, recordTokenUsage, recordUsage, type UsageMeasurement } from './usage.ts';
import type { TokenUsage } from '../../../repo/types.ts';
import type { GatewayCtx } from '../gateway-ctx.ts';
import type { SseOutcome } from '../sse.ts';
import type { EventResultMetadata, TelemetryModelIdentity } from '@floway-dev/upstream';

export const recordSseOutcome = (ctx: GatewayCtx, outcome: SseOutcome, identity: TelemetryModelIdentity, usage: TokenUsage | null): boolean => {
  if (outcome.type === 'completed') {
    ctx.dump?.success(identity, usage);
    return false;
  }
  ctx.dump?.failed('error' in outcome ? outcome.error : outcome.type === 'protocol-error' ? 'Upstream SSE reported an error' : 'Downstream cancelled the SSE response');
  return true;
};

// Terminal settle for a successful upstream call (or a partial-output
// failure where tokens were metered): schedule the usage row and record
// the perf sample as an atomic pair. Passing `requestFinishedAt` lets
// the caller sample the stream-end monotonic timestamp at exactly the
// moment the token stream terminates, so TPOT measures the stream
// itself rather than the settle path. Callers with no such distinction
// (passthrough JSON, the image-generation server tool) omit it and get
// the call-time stamp.
//
// The usage-record D1 write is fire-and-forget. A transient repo failure
// must not surface as a 502 for a request whose upstream response is
// already in flight (or already sent). The runtime's backgroundScheduler
// binds the promise to the request's lifetime — Cloudflare Workers'
// waitUntil binds it to the fetch handler (or, for the WS transport, to
// a session-scoped waitUntil opened on 101), and Node keeps the process
// event loop alive. Settlement schedules a usage increment even when the
// upstream reports no metrics.
export const settle = (
  ctx: GatewayCtx,
  telemetry: PerformanceTelemetryContext | undefined,
  identity: TelemetryModelIdentity,
  usage: TokenUsage | null,
  failed: boolean,
  requestFinishedAt: number = performance.now(),
): void => {
  ctx.backgroundScheduler(recordTokenUsage(ctx.apiKeyId, identity, usage).catch(error => {
    console.error('Failed to record usage:', error);
  }));
  recordPerformance(ctx, telemetry, failed, usage?.output ?? 0, requestFinishedAt);
};

export const settleUsageMeasurement = (
  ctx: GatewayCtx,
  telemetry: PerformanceTelemetryContext | undefined,
  identity: TelemetryModelIdentity,
  measurement: UsageMeasurement,
  failed: boolean,
  requestFinishedAt: number = performance.now(),
): void => {
  const outputTokens = Number(measurement.quantities.output_tokens ?? '0');
  ctx.backgroundScheduler(recordUsage(
    ctx.apiKeyId,
    identity,
    measurement.quantities,
    measurement.pricingFacts,
  ).catch(error => {
    console.error('Failed to record usage:', error);
  }));
  recordPerformance(ctx, telemetry, failed, outputTokens, requestFinishedAt);
};

export const settleBillableTurns = (
  ctx: GatewayCtx,
  metadata: EventResultMetadata,
  failed: boolean,
  requestFinishedAt: number = performance.now(),
): void => {
  ctx.backgroundScheduler(recordBillableTurns(ctx.apiKeyId, metadata.modelIdentity, metadata.billableTurns).catch(error => {
    console.error('Failed to record usage:', error);
  }));
  const outputTokens = metadata.billableTurns?.reduce((sum, turn) => sum + turn.usage.output, 0) ?? 0;
  recordPerformance(ctx, metadata.performance, failed, outputTokens, requestFinishedAt);
};
