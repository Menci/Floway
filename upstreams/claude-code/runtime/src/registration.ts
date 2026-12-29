import { ensureClaudeCodeAccessToken } from './access-token.ts';
import { CLAUDE_CODE_DEFAULT_OPTIONS } from './defaults.ts';
import { getClaudeCodeModels } from './models.ts';
import { claudeCodePipelines } from './pipelines/index.ts';
import { readClaudeCodeMetricResetAt } from './quota-reset.ts';
import { fetchClaudeCodeUsageProbe, persistClaudeCodeUsageProbe } from './usage-probe.ts';
import {
  runScheduledUsageRefresh,
  type UpstreamRecord,
  type UpstreamRegistration,
  type UpstreamScheduledOptions,
} from '@floway-dev/upstream';
import { readClaudeCodeUpstreamState, resolveUpstreamMetricDisplay } from '@floway-dev/upstream-claude-code-shared';

const runClaudeCodeScheduledTask = async (record: UpstreamRecord, options: UpstreamScheduledOptions): Promise<void> => {
  const account = readClaudeCodeUpstreamState(record.state).accounts[0];
  // Setup tokens carry only user:inference; usage requires user:profile.
  // https://github.com/Wei-Shaw/sub2api/blob/3a6fd1c9db07203ca308aaba69e502bc1f35b307/backend/internal/service/account_usage_service.go#L477-L491
  if (account.state !== 'active' || account.tokenKind !== 'oauth') return;
  await runScheduledUsageRefresh(record, options, account.usageProbeSnapshot?.fetchedAt ?? null, async (fetcher, repo) => {
    const access = await ensureClaudeCodeAccessToken({ upstreamId: record.id, repo: repo.upstreams, fetcher });
    const probe = await fetchClaudeCodeUsageProbe(access.entry.token, fetcher);
    await persistClaudeCodeUsageProbe(record.id, probe, repo);
  });
};

export const claudeCodeUpstreamRegistration: UpstreamRegistration = {
  kind: 'claude-code',
  defaultOptions: CLAUDE_CODE_DEFAULT_OPTIONS,
  catalogMode: 'remote',
  resolveUpstreamMetricDisplay,
  readUpstreamMetricResetAt: readClaudeCodeMetricResetAt,
  pipelines: claudeCodePipelines,
  getModels: getClaudeCodeModels,
  runScheduledTask: runClaudeCodeScheduledTask,
};
