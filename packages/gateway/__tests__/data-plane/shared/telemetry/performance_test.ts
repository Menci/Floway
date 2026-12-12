import { beforeEach, describe, expect, it } from 'vitest';

import { persistPerformanceSample, type PerformanceTelemetryContext } from '../../../../src/data-plane/shared/telemetry/performance.ts';
import { InMemoryRepo } from '../../../repo/memory.ts';

const mockPerfTelemetryContext = (
  overrides: Partial<PerformanceTelemetryContext> = {},
): PerformanceTelemetryContext => ({
  keyId: 'test-key',
  model: 'test-model',
  upstream: 'test-upstream',
  operation: 'chat',
  runtimeLocation: 'SJC',
  ...overrides,
});

const telemetry = mockPerfTelemetryContext({
  keyId: 'key_a',
  model: 'claude-opus-4-8',
  upstream: 'anthropic-1',
  runtimeLocation: 'hkg',
});

describe('persistPerformanceSample', () => {
  let repo: InMemoryRepo;

  beforeEach(() => {
    repo = new InMemoryRepo();
  });

  // --- full ttft + tpot sample ---

  it('records sample with ttft measured from upstreamCallStartedAt', async () => {
    await persistPerformanceSample(repo, {
      telemetry,
      failed: false,
      ttftMs: 400,
      firstOutputTokenAt: 500,
      outputTokens: 200,
      requestFinishedAt: 1000,
    });
    const [row] = await repo.performance.listAll();
    // TTFT = 400ms
    expect(row!.ttftMsSum).toBe(400);
    // Stream = (1000 - 500) * 1000 = 500_000μs covers (N-1) = 199 inter-token intervals;
    // TPOT = 500_000 / 199 ≈ 2513 μs/tok.
    expect(row!.tpotUsSum).toBe(2_513);
    expect(row).toMatchObject({ requests: 1, ttftSamplesOk: 1, errorsWithOutput: 0, tpotSamples: 1 });
  });

  // --- partial-output failure ---

  it('records TTFT+TPOT sample AND routes to errorsWithOutput when a stream fails after emitting tokens', async () => {
    await persistPerformanceSample(repo, {
      telemetry,
      failed: true,
      ttftMs: 400,
      firstOutputTokenAt: 500,
      outputTokens: 200,
      requestFinishedAt: 1000,
    });
    const [row] = await repo.performance.listAll();
    expect(row).toMatchObject({
      requests: 1,
      ttftSamplesOk: 0,
      errorsWithOutput: 1,
      errorsNoOutput: 0,
      neutral: 0,
      tpotSamples: 1,
    });
    expect(row!.ttftMsSum).toBe(400);
    expect(row!.tpotUsSum).toBe(2_513);
    expect(row!.buckets.some(b => b.metric === 'ttft_ms')).toBe(true);
    expect(row!.buckets.some(b => b.metric === 'tpot_us')).toBe(true);
  });

  // --- invariants ---

  it('throws on negative outputTokens — an upstream that reports a negative token count is data corruption, not a value to floor', () => {
    expect(() => persistPerformanceSample(repo, {
      telemetry,
      failed: false,
      ttftMs: 50,
      firstOutputTokenAt: 100,
      outputTokens: -1,
      requestFinishedAt: 400,
    })).toThrow();
  });
});
