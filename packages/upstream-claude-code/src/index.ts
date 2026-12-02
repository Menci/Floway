import { CLAUDE_CODE_DEFAULT_FLAGS, CLAUDE_CODE_UNAVAILABLE_FLAGS } from './defaults.ts';
import { createClaudeCodeUpstream } from './upstream.ts';
import type { UpstreamModule } from '@floway-dev/upstream';

export const claudeCodeUpstreamModule: UpstreamModule = {
  create: createClaudeCodeUpstream,
  defaultFlags: CLAUDE_CODE_DEFAULT_FLAGS,
  unavailableFlags: CLAUDE_CODE_UNAVAILABLE_FLAGS,
};

export * from './config.ts';
export * from './state.ts';
export * from './constants.ts';
export * from './access-token.ts';
export * from './auth/identity.ts';
export * from './auth/import.ts';
export * from './auth/oauth.ts';
export * from './usage-probe.ts';
export * from './log.ts';
export * from './quota.ts';
export * from './pricing.ts';
export * from './fetch.ts';
export * from './upstream.ts';
export {
  buildBillingBlock,
  CLAUDE_CLI_VERSION,
  CLAUDE_CODE_HEADERS_HAIKU,
  CLAUDE_CODE_HEADERS_SONNET_OPUS,
  computeCcVersionFingerprint,
  DEFAULT_TEMPLATE_BLOCK,
  IDENTITY_BLOCK,
  isClaudeCodeShapedRequest,
  parseMetadataUserID,
  pickClaudeCodeHeaders,
  type ClaudeCodeShapedRequestInput,
  type ParsedUserId,
} from '@floway-dev/upstream/client-profiles';

export { claudeCodeProbeMetrics } from './upstream-metrics.ts';
