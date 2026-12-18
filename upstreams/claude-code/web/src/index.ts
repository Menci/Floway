import type { ClaudeCodeRecord } from './account';
import { ClaudeCodeConfig } from './config-section';
import { claudeCodeWebMeta } from './meta';
import { defineUpstreamWebRegistration } from '@floway-dev/upstream-web';

export const claudeCodeWebRegistration = defineUpstreamWebRegistration<ClaudeCodeRecord>()({
  ...claudeCodeWebMeta,
  // Stated literally alongside the spread because tools/plugin-sdk scans src/index.ts statically for displayName.
  displayName: 'Claude Code',
  ConfigSection: ClaudeCodeConfig,
});
