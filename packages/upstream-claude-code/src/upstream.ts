import { ensureClaudeCodeAccessToken } from './access-token.ts';
import { assertClaudeCodeUpstreamRecord } from './config.ts';
import { CLAUDE_CODE_DEFAULT_FLAGS } from './defaults.ts';
import { buildClaudeCodeCatalog, fetchClaudeCodeModelsList } from './models.ts';
import { claudeCodePipelines } from './pipelines/index.ts';
import { runClaudeCodeScheduledTask } from './scheduled.ts';
import { assertClaudeCodeUpstreamState } from './state.ts';
import { resolveEffectiveFlags, type UpstreamPlugin } from '@floway-dev/upstream';

export const claudeCodeUpstreamPlugin: UpstreamPlugin = {
  kind: 'claude-code',
  defaultFlags: CLAUDE_CODE_DEFAULT_FLAGS,
  pipelines: claudeCodePipelines,
  getModels: async (record, options) => {
    assertClaudeCodeUpstreamRecord(record);
    assertClaudeCodeUpstreamState(record.state);
    const enabledFlags = resolveEffectiveFlags([CLAUDE_CODE_DEFAULT_FLAGS, record.flagOverrides]);
    const access = await ensureClaudeCodeAccessToken({
      upstreamId: record.id,
      repo: options.repo.upstreams,
      fetcher: options.fetcher,
    });
    const apiModels = await fetchClaudeCodeModelsList(access.entry.token, options.fetcher);
    return buildClaudeCodeCatalog(apiModels, enabledFlags);
  },
  runScheduledTask: (record, options) => runClaudeCodeScheduledTask(record, options),
};
