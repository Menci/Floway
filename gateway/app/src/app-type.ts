import type { BUILTIN_UPSTREAM_PLUGINS } from './upstreams/index.ts';
import type { ProxyFallbackEntry, UpstreamModelsFailureResponse } from '@floway-dev/upstream';
import type {
  BlueprintResponseForPlugins,
  BlueprintSerializedForPlugins,
  DashboardUpstreamRecordForPlugins,
  FullResponseForPlugins,
  FullSerializedForPlugins,
  ListedUpstreamModel,
  ModelsCacheStatus,
  RedactedResponseForPlugins,
  RedactedSerializedForPlugins,
} from '@floway-dev/upstream-control-plane';

export type { ControlPlaneAppType } from './app.ts';
export type { ListedUpstreamModel, ModelsCacheStatus, ProxyFallbackEntry, UpstreamModelsFailureResponse };

export type RedactedSerializedUpstreamRecord = RedactedSerializedForPlugins<typeof BUILTIN_UPSTREAM_PLUGINS>;
export type FullSerializedUpstreamRecord = FullSerializedForPlugins<typeof BUILTIN_UPSTREAM_PLUGINS>;
export type BlueprintSerializedUpstreamRecord = BlueprintSerializedForPlugins<typeof BUILTIN_UPSTREAM_PLUGINS>;
export type RedactedUpstreamResponse = RedactedResponseForPlugins<typeof BUILTIN_UPSTREAM_PLUGINS>;
export type FullUpstreamResponse = FullResponseForPlugins<typeof BUILTIN_UPSTREAM_PLUGINS>;
export type BlueprintUpstreamResponse = BlueprintResponseForPlugins<typeof BUILTIN_UPSTREAM_PLUGINS>;
export type UpstreamRecord = DashboardUpstreamRecordForPlugins<typeof BUILTIN_UPSTREAM_PLUGINS>;

export type { AzureUpstreamConfig } from '@floway-dev/upstream-azure-control-plane';
export type {
  ChatGPTAccountCredentialState,
  ChatGPTQuotaSnapshot,
  ChatGPTQuotaSnapshotMap,
  ChatGPTRateLimitResetCredit,
  ChatGPTRateLimitResetCredits,
  ChatGPTUpstreamConfig,
  ChatGPTUpstreamState,
} from '@floway-dev/upstream-chatgpt-control-plane';
export type {
  ClaudeCodeAccessTokenSummary,
  ClaudeCodeAccountCredentialSummary,
  ClaudeCodeQuotaSnapshotData,
  ClaudeCodeQuotaSnapshotEntry,
  ClaudeCodeQuotaWindow,
  ClaudeCodeUpstreamConfig,
  ClaudeCodeUpstreamState,
} from '@floway-dev/upstream-claude-code-control-plane';
export type {
  CopilotUpstreamConfig,
  CopilotUpstreamState,
  CopilotUser,
} from '@floway-dev/upstream-copilot-control-plane';
export type {
  CustomModelsFetch,
  CustomUpstreamConfig,
} from '@floway-dev/upstream-custom-control-plane';
export type { KimiCodeUpstreamConfig } from '@floway-dev/upstream-kimi-code-control-plane';
export type { OllamaUpstreamConfig } from '@floway-dev/upstream-ollama-control-plane';
export type { VertexUpstreamConfig, VertexUpstreamState } from '@floway-dev/upstream-vertex-control-plane';
