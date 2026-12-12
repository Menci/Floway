import { currentHour, type PerformanceTelemetryContext } from '@floway-dev/gateway-contracts';
import type { PerformanceDimensions } from '@floway-dev/gateway-contracts';
import type { Repo } from '@floway-dev/gateway-repo';

export type { PerformanceTelemetryContext };

interface PerformanceRecordingInput {
  readonly telemetry: PerformanceTelemetryContext;
  readonly failed: boolean;
  readonly ttftMs: number | null;
  readonly firstOutputTokenAt: number | null;
  readonly outputTokens: number;
  readonly requestFinishedAt: number;
}

export const persistPerformanceSample = (
  repo: Repo,
  input: PerformanceRecordingInput,
): Promise<void> => {
  if (input.outputTokens < 0) throw new Error(`recordPerformance: negative outputTokens=${input.outputTokens}`);
  const dims: PerformanceDimensions = { ...input.telemetry, hour: currentHour() };
  if (
    input.telemetry.operation !== 'chat'
    || input.ttftMs === null
    || input.firstOutputTokenAt === null
    || (input.failed && input.outputTokens === 0)
  ) {
    return input.failed
      ? repo.performance.recordZeroOutputError(dims)
      : repo.performance.recordNeutral(dims);
  }
  const success = !input.failed;
  if (input.outputTokens < 2) {
    return repo.performance.recordSample({ ...dims, ttftMs: input.ttftMs, success });
  }
  // The first observed decode signal approximates the first sampled token,
  // including private reasoning without visible text. Estimate the following
  // inter-token generation interval using outputTokens - 1, following the
  // OpenTelemetry GenAI spec
  // gen_ai.server.time_per_output_token
  // (https://github.com/open-telemetry/semantic-conventions-genai/blob/953dd22e3cecd3a397d742c349d2435d59c8b771/docs/gen-ai/gen-ai-metrics.md#metric-gen_aiservertime_per_output_token)
  // and Envoy AI Gateway
  // (https://aigateway.envoyproxy.io/docs/capabilities/observability/metrics/).
  const streamDeltaMs = input.requestFinishedAt - input.firstOutputTokenAt;
  const tpotUs = Math.round((streamDeltaMs * 1_000) / (input.outputTokens - 1));
  return repo.performance.recordSample({ ...dims, ttftMs: input.ttftMs, tpotUs, success });
};
