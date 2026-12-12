import type { BUILTIN_UPSTREAM_PLUGINS } from './upstreams/index.ts';
import type { DashboardUpstreamRecordForPlugins } from '@floway-dev/upstream-control-plane';

export type { ControlPlaneAppType } from './app.ts';
export type { UpstreamModelsFailureResponse } from '@floway-dev/upstream';

export type UpstreamRecord = DashboardUpstreamRecordForPlugins<typeof BUILTIN_UPSTREAM_PLUGINS>;

export type {
  ChatGPTAccountCredentialState,
  ChatGPTQuotaSnapshot,
  ChatGPTQuotaSnapshotMap,
  ChatGPTRateLimitResetCredit,
  ChatGPTRateLimitResetCredits,
} from '@floway-dev/upstream-chatgpt-control-plane';
export type {
  ClaudeCodeAccountCredentialSummary,
  ClaudeCodeQuotaSnapshotData,
  ClaudeCodeQuotaWindow,
} from '@floway-dev/upstream-claude-code-control-plane';
