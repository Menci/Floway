import { ensureClaudeCodeAccessTokenInternal, type ClaudeCodeInFlightEnsures } from './access-token.ts';
import { assertClaudeCodeUpstreamRecord } from './config.ts';
import { assertClaudeCodeUpstreamState } from './state.ts';
import { fetchClaudeCodeUsageProbe, persistClaudeCodeUsageProbe } from './usage-probe.ts';
import {
  getUpstreamRuntimeRepo,
  runScheduledUsageRefresh,
  type UpstreamRecord,
  type UpstreamRuntimeRepo,
  type UpstreamScheduledOptions,
} from '@floway-dev/upstream';

export const runClaudeCodeScheduledTask = async (
  record: UpstreamRecord,
  options: UpstreamScheduledOptions,
  resolveRepo: () => UpstreamRuntimeRepo = getUpstreamRuntimeRepo,
  inFlight?: ClaudeCodeInFlightEnsures,
): Promise<void> => {
  assertClaudeCodeUpstreamRecord(record);
  assertClaudeCodeUpstreamState(record.state);
  const account = record.state.accounts[0];
  // Setup tokens carry only user:inference; usage requires user:profile.
  // https://github.com/Wei-Shaw/sub2api/blob/3a6fd1c9db07203ca308aaba69e502bc1f35b307/backend/internal/service/account_usage_service.go#L477-L491
  if (account.state !== 'active' || account.tokenKind !== 'oauth') return;
  await runScheduledUsageRefresh(record, options, account.usageProbeSnapshot?.fetchedAt ?? null, async (fresh, fetcher) => {
    const repo = resolveRepo();
    const access = await ensureClaudeCodeAccessTokenInternal({
      upstreamId: fresh.id,
      repo: repo.upstreams,
      fetcher,
      ...(inFlight === undefined ? {} : { inFlight }),
    });
    const probe = await fetchClaudeCodeUsageProbe(access.entry.token, fetcher);
    await persistClaudeCodeUsageProbe(fresh.id, probe, repo);
  });
};
