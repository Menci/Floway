import type { BUILTIN_UPSTREAM_REGISTRATIONS } from './upstreams/index.ts';
import type { DashboardUpstreamRecordForUpstreams } from '@floway-dev/upstream-control-plane';

export type { ControlPlaneAppType } from './app.ts';
export type { UpstreamModelsFailureResponse } from '@floway-dev/upstream';

export type UpstreamRecord = DashboardUpstreamRecordForUpstreams<typeof BUILTIN_UPSTREAM_REGISTRATIONS>;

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
