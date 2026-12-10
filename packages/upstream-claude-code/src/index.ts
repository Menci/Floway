import { CLAUDE_CODE_DEFAULT_FLAGS } from './defaults.ts';
import { getClaudeCodeModels } from './models.ts';
import { claudeCodePipelines } from './pipelines/index.ts';
import { runClaudeCodeScheduledTask } from './scheduled.ts';
import { upstreamRegistry, type UpstreamRegistration } from '@floway-dev/upstream';

export const claudeCodeUpstreamRegistration: UpstreamRegistration = {
  kind: 'claude-code',
  defaultFlags: CLAUDE_CODE_DEFAULT_FLAGS,
  pipelines: claudeCodePipelines,
  getModels: getClaudeCodeModels,
  runScheduledTask: runClaudeCodeScheduledTask,
};

upstreamRegistry.register(claudeCodeUpstreamRegistration);

export { getClaudeCodeModels } from './models.ts';

export * from './config.ts';
export * from './state.ts';
export * from './constants.ts';
export * from './access-token.ts';
export * from './auth/identity.ts';
export * from './auth/import.ts';
export * from './auth/oauth.ts';
export * from './usage-probe.ts';
export * from './detection.ts';
export * from './headers.ts';
export * from './log.ts';
export * from './quota.ts';
export * from './pricing.ts';

export { claudeCodeProbeMetrics } from './upstream-metrics.ts';
