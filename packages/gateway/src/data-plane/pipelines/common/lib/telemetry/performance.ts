import type { PerformanceDimensions, Repo } from '../../../../../repo/types.ts';
import type { PerformanceOperation } from '@floway-dev/upstream';

export interface PerformanceMeasurement {
  readonly operation: PerformanceOperation;
  readonly upstream: string;
  readonly model: string;
  readonly failed: boolean;
  readonly ttftMs: number | null;
  readonly tpotUs?: number;
}

export const recordPerformanceMeasurement = async (
  repo: Pick<Repo, 'performance'>,
  dimensions: PerformanceDimensions,
  sample: Pick<PerformanceMeasurement, 'failed' | 'ttftMs' | 'tpotUs'>,
): Promise<void> => {
  const { failed, ttftMs, tpotUs } = sample;
  if (ttftMs !== null) {
    await repo.performance.recordSample({
      ...dimensions,
      ttftMs,
      success: !failed,
      ...(tpotUs === undefined ? {} : { tpotUs }),
    });
  } else if (failed) {
    await repo.performance.recordZeroOutputError(dimensions);
  } else {
    await repo.performance.recordNeutral(dimensions);
  }
};
