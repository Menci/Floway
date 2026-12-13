import { getRepo } from '@floway-dev/gateway-repo';

const UPSTREAM_RESPONSES_STATE_SWEEP_BATCH_SIZE = 500;
const UPSTREAM_RESPONSES_STATE_SWEEP_MAX_BATCHES = 20;

export const sweepResponsesUpstreamLinks = async (nowMs: number): Promise<number> => {
  const store = getRepo().responsesUpstreamLinks;
  let totalDeleted = 0;
  for (let batch = 0; batch < UPSTREAM_RESPONSES_STATE_SWEEP_MAX_BATCHES; batch++) {
    const deleted = await store.deleteExpiredBatch(nowMs, UPSTREAM_RESPONSES_STATE_SWEEP_BATCH_SIZE);
    totalDeleted += deleted;
    if (deleted < UPSTREAM_RESPONSES_STATE_SWEEP_BATCH_SIZE) break;
  }
  return totalDeleted;
};

export const sweepUpstreamResponsesState = async (nowMs: number): Promise<number> => {
  const store = getRepo().upstreamResponsesState;
  let totalDeleted = 0;
  for (let batch = 0; batch < UPSTREAM_RESPONSES_STATE_SWEEP_MAX_BATCHES; batch++) {
    const deleted = await store.deleteExpiredBatch(nowMs, UPSTREAM_RESPONSES_STATE_SWEEP_BATCH_SIZE);
    totalDeleted += deleted;
    if (deleted < UPSTREAM_RESPONSES_STATE_SWEEP_BATCH_SIZE) break;
  }
  totalDeleted += await sweepResponsesUpstreamLinks(nowMs);
  return totalDeleted;
};
