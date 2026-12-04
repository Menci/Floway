import { ensureClaudeCodeAccessToken } from './access-token.ts';
import { assertClaudeCodeUpstreamRecord } from './config.ts';
import { CLAUDE_CODE_DEFAULT_FLAGS } from './defaults.ts';
import { buildClaudeCodeCatalog, fetchClaudeCodeModelsList } from './models.ts';
import { claudeCodePipelines } from './pipelines/index.ts';
import { runClaudeCodeScheduledTask } from './scheduled.ts';
import { assertClaudeCodeUpstreamState } from './state.ts';
import {
  resolveEffectiveFlags,
  type UpstreamGetModelsOptions,
  type UpstreamModel,
  type UpstreamPlugin,
  type UpstreamRecord,
} from '@floway-dev/upstream';

export const getClaudeCodeModels = async (
  record: UpstreamRecord,
  options: UpstreamGetModelsOptions,
): Promise<readonly UpstreamModel[]> => {
  assertClaudeCodeUpstreamRecord(record);
  assertClaudeCodeUpstreamState(record.state);
  const enabledFlags = resolveEffectiveFlags([CLAUDE_CODE_DEFAULT_FLAGS, record.flagOverrides]);

  // Catalog refresh mints an access token and hits /v1/models on every
  // dispatcher poll. `ensureClaudeCodeAccessToken` flips the row to
  // `refresh_failed` and throws `ClaudeCodeOAuthSessionTerminatedError`
  // when the refresh_token has died; the throw propagates so the catalog
  // cache records the failure and surfaces it on the dashboard.
  const access = await ensureClaudeCodeAccessToken({
    upstreamId: record.id,
    repo: options.repo.upstreams,
    fetcher: options.fetcher,
  });
  const apiModels = await fetchClaudeCodeModelsList(access.entry.token, options.fetcher);
  return buildClaudeCodeCatalog(apiModels, enabledFlags);
};

export const claudeCodeUpstreamPlugin: UpstreamPlugin = {
  kind: 'claude-code',
  defaultFlags: CLAUDE_CODE_DEFAULT_FLAGS,
  pipelines: claudeCodePipelines,
  getModels: getClaudeCodeModels,
  runScheduledTask: runClaudeCodeScheduledTask,
};
