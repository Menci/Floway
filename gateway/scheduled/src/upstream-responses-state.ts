import { getRepo } from '@floway-dev/gateway-repo';

const UPSTREAM_RESPONSES_STATE_SWEEP_BATCH_SIZE = 500;
const UPSTREAM_RESPONSES_STATE_SWEEP_MAX_BATCHES = 20;

const drainExpiredBatches = async (
  store: { deleteExpiredBatch(nowMs: number, limit: number): Promise<number> },
  nowMs: number,
): Promise<number> => {
  let totalDeleted = 0;
  for (let batch = 0; batch < UPSTREAM_RESPONSES_STATE_SWEEP_MAX_BATCHES; batch++) {
    const deleted = await store.deleteExpiredBatch(nowMs, UPSTREAM_RESPONSES_STATE_SWEEP_BATCH_SIZE);
    totalDeleted += deleted;
    if (deleted < UPSTREAM_RESPONSES_STATE_SWEEP_BATCH_SIZE) break;
  }
  return totalDeleted;
};

export const sweepUpstreamResponsesState = async (nowMs: number): Promise<number> => {
  const repo = getRepo();
  let totalDeleted = await drainExpiredBatches(repo.upstreamResponsesState, nowMs);
  totalDeleted += await drainExpiredBatches(repo.openaiResponsesUpstreamLinks, nowMs);
  return totalDeleted;
};
