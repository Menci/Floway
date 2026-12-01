import { createClaudeCodeInFlightEnsures } from './access-token.ts';
import { CLAUDE_CODE_DEFAULT_FLAGS } from './defaults.ts';
import { getClaudeCodeModels } from './models.ts';
import { createClaudeCodePipelines } from './pipelines/index.ts';
import { runClaudeCodeScheduledTask } from './scheduled.ts';
import { createClaudeCodeService } from './service.ts';
import {
  getUpstreamRuntimeRepo,
  type Fetcher,
  type UpstreamModule,
  type UpstreamPlugin,
  type UpstreamRecord,
  type UpstreamRuntimeRepo,
  type UpstreamScheduledOptions,
} from '@floway-dev/upstream';

export interface CreateClaudeCodePluginOptions {
  readonly repo?: UpstreamRuntimeRepo;
}

export const claudeCodeUpstreamModule: UpstreamModule = {
  defaultFlags: CLAUDE_CODE_DEFAULT_FLAGS,
  getModels: (record: UpstreamRecord, fetcher: Fetcher) => getClaudeCodeModels(record, fetcher),
  runScheduledTask: (record: UpstreamRecord, options: UpstreamScheduledOptions) =>
    runClaudeCodeScheduledTask(record, options),
};

export const createClaudeCodePlugin = (options?: CreateClaudeCodePluginOptions): UpstreamPlugin => {
  const repo = options?.repo;
  const resolveRepo = repo === undefined ? getUpstreamRuntimeRepo : () => repo;
  const inFlight = createClaudeCodeInFlightEnsures();
  const service = createClaudeCodeService(resolveRepo, inFlight);
  return Object.freeze({
    kind: 'claude-code',
    defaultFlags: CLAUDE_CODE_DEFAULT_FLAGS,
    getModels: (record: UpstreamRecord, fetcher: Fetcher) => getClaudeCodeModels(record, fetcher, resolveRepo, inFlight),
    runScheduledTask: (record: UpstreamRecord, taskOptions: UpstreamScheduledOptions) =>
      runClaudeCodeScheduledTask(record, taskOptions, resolveRepo, inFlight),
    pipelines: createClaudeCodePipelines(service),
  });
};

export * from './config.ts';
export * from './state.ts';
export * from './constants.ts';
export {
  ensureClaudeCodeAccessToken,
  invalidateClaudeCodeAccessToken,
  type ClaudeCodeAccessTokenEntry,
  type EnsureClaudeCodeAccessTokenArgs,
  type EnsuredAccessToken,
} from './access-token.ts';
export * from './auth/identity.ts';
export * from './auth/import.ts';
export * from './auth/oauth.ts';
export * from './usage-probe.ts';
export * from './detection.ts';
export * from './headers.ts';
export * from './log.ts';
export * from './quota.ts';
export * from './pipelines/chat/anthropic-messages/lib/system-blocks.ts';
export * from './pricing.ts';

export { claudeCodeProbeMetrics } from './upstream-metrics.ts';
