import { firstOutputTokenSignal } from './first-output-token.ts';
import type { GatewayCtx } from '../../shared/gateway-ctx.ts';
import { telemetryModelIdentity, upstreamPerformanceContext } from '../../shared/telemetry/attribution.ts';
import type { ProtocolFrame } from '@floway-dev/protocols/common';
import { eventResult, readUpstreamApiError, type ChatTargetApi, type EventResultMetadata, type ExecuteResult, type ModelCandidate, type UpstreamStreamResult } from '@floway-dev/upstream';

export const upstreamStreamResultToExecuteResult = async <TEvent>(
  upstreamResult: UpstreamStreamResult<TEvent>,
  candidate: ModelCandidate,
  targetApi: ChatTargetApi,
  ctx: GatewayCtx,
): Promise<ExecuteResult<ProtocolFrame<TEvent>>> => {
  const context = upstreamPerformanceContext(ctx, candidate, 'chat');
  if (!upstreamResult.ok) {
    return { ...(await readUpstreamApiError(upstreamResult.http, candidate.upstream.upstreamId)), performance: context };
  }
  const identity = telemetryModelIdentity(candidate, upstreamResult.modelKey);
  let resolveFinal!: (metadata: EventResultMetadata) => void;
  const finalMetadata = new Promise<EventResultMetadata>(resolve => { resolveFinal = resolve; });
  const settleMetadata = (): void => {
    ctx.abortSignal?.removeEventListener('abort', settleMetadata);
    resolveFinal({
      modelIdentity: identity,
      ...(context !== undefined ? { performance: context } : {}),
    });
  };
  // Every streaming response resolves its metadata here, and the respond layer
  // awaits it in a `finally`. A transport that walks away without closing the
  // generator would otherwise hang that await forever, so the abort settles it
  // too; whichever fires first wins, and the later call is a no-op.
  ctx.abortSignal?.addEventListener('abort', settleMetadata, { once: true });
  // Timing follows ordinary upstream-stream consumption. Upstream buffering
  // and downstream backpressure can delay observation of the first signal.
  const stampedEvents = (async function* () {
    try {
      for await (const frame of upstreamResult.events) {
        if (ctx.attempt.timing.firstOutputTokenAt === null) {
          const signal = firstOutputTokenSignal(frame, targetApi);
          if (signal !== null) {
            ctx.attempt.timing.firstOutputTokenAt = performance.now();
            if (signal.type === 'runtime-output') {
              console.warn('Floway: first output timing started from runtime output without an earlier decode signal in this response', {
                outputType: signal.outputType,
                upstream: identity.upstream,
                model: identity.model,
                modelKey: identity.modelKey,
              });
            }
          }
        }
        yield frame;
      }
    } finally {
      settleMetadata();
    }
  })();
  return {
    ...eventResult(stampedEvents, identity, { performance: context, http: upstreamResult.http }),
    finalMetadata,
  };
};
