import { getRepo } from '../repo/index.ts';

export const UPSTREAM_RESPONSES_STATE_SWEEP_BATCH_SIZE = 500;
export const UPSTREAM_RESPONSES_STATE_SWEEP_MAX_BATCHES = 20;

export const sweepUpstreamResponsesState = async (nowMs: number): Promise<number> => {
  const store = getRepo().upstreamResponsesState;
  let totalDeleted = 0;
  for (let batch = 0; batch < UPSTREAM_RESPONSES_STATE_SWEEP_MAX_BATCHES; batch++) {
    const deleted = await store.deleteExpiredBatch(nowMs, UPSTREAM_RESPONSES_STATE_SWEEP_BATCH_SIZE);
    totalDeleted += deleted;
    if (deleted < UPSTREAM_RESPONSES_STATE_SWEEP_BATCH_SIZE) break;
  }
  return totalDeleted;
};
