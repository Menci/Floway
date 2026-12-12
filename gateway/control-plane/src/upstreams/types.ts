import type { ModelEndpoints, ModelPrefixConfig } from '@floway-dev/protocols/common';
import type {
  ProxyFallbackEntry,
  UpstreamModelConfig,
  UpstreamOptionDefaults,
  UpstreamOptionOverrides,
} from '@floway-dev/upstream';
import type { AzureUpstreamConfig as StoredAzureUpstreamConfig } from '@floway-dev/upstream-azure';
import type {
  ChatGPTAccountCredential,
  ChatGPTAccountIdentity,
  ChatGPTQuotaSnapshot,
  ChatGPTQuotaSnapshotMap,
  ChatGPTRateLimitResetCredit,
  ChatGPTRateLimitResetCredits,
  ChatGPTUpstreamConfig as StoredChatGPTUpstreamConfig,
  ChatGPTUpstreamState as StoredChatGPTUpstreamState,
} from '@floway-dev/upstream-chatgpt';
import type {
  ClaudeCodeAccessTokenEntry,
  ClaudeCodeAccountCredential,
  ClaudeCodeAccountIdentity,
  ClaudeCodeQuotaSnapshot,
  ClaudeCodeQuotaSnapshotEntry as StoredClaudeCodeQuotaSnapshotEntry,
  ClaudeCodeQuotaWindow,
  ClaudeCodeUpstreamConfig as StoredClaudeCodeUpstreamConfig,
  ClaudeCodeUpstreamState as StoredClaudeCodeUpstreamState,
  ClaudeCodeUsageProbeSnapshotEntry,
} from '@floway-dev/upstream-claude-code';
import type {
  CopilotQuotaSnapshotEntry,
  CopilotSeatEntry as StoredCopilotSeatEntry,
  CopilotUpstreamConfig as StoredCopilotUpstreamConfig,
  CopilotUpstreamState as StoredCopilotUpstreamState,
} from '@floway-dev/upstream-copilot';
import type {
  CustomModelsFetch,
  CustomUpstreamConfig as StoredCustomUpstreamConfig,
} from '@floway-dev/upstream-custom';
import type { KimiCodeUpstreamConfig as StoredKimiCodeUpstreamConfig, KimiCodeUpstreamState as StoredKimiCodeUpstreamState } from '@floway-dev/upstream-kimi-code';
import type {
  OllamaUpstreamConfig as StoredOllamaUpstreamConfig,
  OllamaUpstreamState as StoredOllamaUpstreamState,
} from '@floway-dev/upstream-ollama';
import type {
  VertexUpstreamConfig as StoredVertexUpstreamConfig,
  VertexUpstreamState as StoredVertexUpstreamState,
} from '@floway-dev/upstream-vertex';

export type { ClaudeCodeQuotaWindow, ChatGPTQuotaSnapshot, ChatGPTQuotaSnapshotMap, ChatGPTRateLimitResetCredit, ChatGPTRateLimitResetCredits, CustomModelsFetch, ProxyFallbackEntry };
export type { UpstreamModelsFailureResponse } from '@floway-dev/upstream';

type CustomConfigFields = Pick<
  StoredCustomUpstreamConfig,
  'baseUrl' | 'endpoints' | 'ingressHeadersRules' | 'modelsFetch' | 'openaiResponsesRetentionSeconds' | 'pathOverrides'
>;

export type CustomUpstreamConfig = CustomConfigFields & {
  apiKey?: string;
  apiKeySet?: boolean;
};

export type AzureUpstreamConfig = Omit<StoredAzureUpstreamConfig, 'apiKey'> & {
  apiKey?: string;
  apiKeySet?: boolean;
};

export type VertexUpstreamConfig = Omit<StoredVertexUpstreamConfig, 'credentials'> & {
  credentials?: string;
  credentialsSet?: boolean;
};

export interface VertexUpstreamState {
  accessToken: { expiresAt: number } | null;
}

export type CopilotUser = StoredCopilotUpstreamConfig['user'];

export type CopilotUpstreamConfig = Omit<StoredCopilotUpstreamConfig, 'githubToken'> & {
  githubToken?: string;
  githubTokenSet?: boolean;
};

export interface CopilotUpstreamState {
  copilotToken: { baseUrl: string } | null;
  // Upstream-owned identifiers with no secret in them, so the slot crosses
  // whole, like the quota snapshot below it.
  seat: StoredCopilotSeatEntry | null;
  // The quota snapshot is upstream-owned numbers with no secret in it, so
  // unlike the token beside it there is nothing to redact and it crosses
  // whole. Whichever source saw the seat last wrote it: the data plane
  // harvests one off every response, and an explicit refresh writes the same
  // shape.
  quotaSnapshot: CopilotQuotaSnapshotEntry | null;
}

export type ChatGPTUpstreamConfig = Omit<StoredChatGPTUpstreamConfig, 'accounts'> & {
  accounts: ChatGPTAccountIdentity[];
};

export type KimiCodeUpstreamConfig = Omit<StoredKimiCodeUpstreamConfig, 'apiKey'> & { apiKey?: string; apiKeySet?: boolean };

export type OllamaUpstreamConfig = Omit<StoredOllamaUpstreamConfig, 'apiKey'> & {
  apiKey?: string | null;
  apiKeySet?: boolean;
};

export type ChatGPTAccountCredentialState = Pick<
  ChatGPTAccountCredential,
  'chatgptAccountId' | 'state' | 'state_message' | 'state_updated_at'
> & {
  accessToken?: ChatGPTAccountCredential['accessToken'];
  refresh_token?: string | null;
  refresh_token_set?: boolean;
};

export interface ChatGPTUpstreamState {
  accounts: ChatGPTAccountCredentialState[];
}

export type ClaudeCodeUpstreamConfig = Omit<StoredClaudeCodeUpstreamConfig, 'accounts'> & {
  accounts: ClaudeCodeAccountIdentity[];
};

export type ClaudeCodeAccessTokenSummary = Omit<ClaudeCodeAccessTokenEntry, 'token'> & {
  token?: string;
};

export type ClaudeCodeQuotaSnapshotData = ClaudeCodeQuotaSnapshot;
export type ClaudeCodeQuotaSnapshotEntry = StoredClaudeCodeQuotaSnapshotEntry;

export type ClaudeCodeAccountCredentialSummary = Pick<
  ClaudeCodeAccountCredential,
  'accountUuid' | 'state' | 'stateMessage' | 'stateUpdatedAt' | 'tokenKind'
> & {
  refreshToken?: string | null;
  refreshTokenSet?: boolean;
  accessToken: ClaudeCodeAccessTokenSummary | null;
  quotaSnapshot: ClaudeCodeQuotaSnapshotEntry | null;
  usageProbeSnapshot: ClaudeCodeUsageProbeSnapshotEntry | null;
};

export interface ClaudeCodeUpstreamState {
  accounts: ClaudeCodeAccountCredentialSummary[];
}

interface SerializedUpstreamRecordBase {
  id: string;
  name: string;
  enabled: boolean;
  usage_refresh_interval_minutes: number;
  sort_order: number;
  created_at: string;
  updated_at: string;
  option_overrides: UpstreamOptionOverrides;
  option_defaults: UpstreamOptionDefaults;
  disabled_public_model_ids: string[];
  proxy_fallback_list: ProxyFallbackEntry[];
  model_prefix: ModelPrefixConfig | null;
  hue: number;
}

type RedactedCustomConfig = CustomConfigFields & { apiKeySet: boolean };
type RedactedAzureConfig = Omit<StoredAzureUpstreamConfig, 'apiKey'> & { apiKeySet: boolean };
type RedactedVertexConfig = Omit<StoredVertexUpstreamConfig, 'credentials'> & { credentialsSet: boolean };
type RedactedCopilotConfig = Omit<StoredCopilotUpstreamConfig, 'githubToken'> & { githubTokenSet: boolean };
type RedactedKimiCodeConfig = Omit<StoredKimiCodeUpstreamConfig, 'apiKey'> & { apiKeySet: boolean };
type RedactedOllamaConfig = Omit<StoredOllamaUpstreamConfig, 'apiKey'> & { apiKeySet: boolean };

type RedactedChatGPTCredential = Pick<
  ChatGPTAccountCredential,
  'chatgptAccountId' | 'state' | 'state_message' | 'state_updated_at'
> & { refresh_token_set: boolean };

type RedactedClaudeCodeCredential = Pick<
  ClaudeCodeAccountCredential,
  'accountUuid' | 'state' | 'stateMessage' | 'stateUpdatedAt' | 'tokenKind'
> & {
  refreshTokenSet: boolean;
  accessToken: Omit<ClaudeCodeAccessTokenEntry, 'token'> | null;
  quotaSnapshot: ClaudeCodeQuotaSnapshotEntry | null;
  usageProbeSnapshot: ClaudeCodeUsageProbeSnapshotEntry | null;
};

export type RedactedSerializedUpstreamRecord =
  | (SerializedUpstreamRecordBase & { kind: 'custom'; config: RedactedCustomConfig; manual_models: UpstreamModelConfig[]; state: null })
  | (SerializedUpstreamRecordBase & { kind: 'azure'; config: RedactedAzureConfig; manual_models: UpstreamModelConfig[]; state: null })
  | (SerializedUpstreamRecordBase & { kind: 'vertex'; config: RedactedVertexConfig; manual_models: UpstreamModelConfig[]; state: VertexUpstreamState | null })
  | (SerializedUpstreamRecordBase & { kind: 'copilot'; config: RedactedCopilotConfig; state: CopilotUpstreamState | null })
  | (SerializedUpstreamRecordBase & { kind: 'chatgpt'; config: StoredChatGPTUpstreamConfig; state: { accounts: RedactedChatGPTCredential[] } })
  | (SerializedUpstreamRecordBase & { kind: 'claude-code'; config: StoredClaudeCodeUpstreamConfig; state: { accounts: RedactedClaudeCodeCredential[] } })
  | (SerializedUpstreamRecordBase & { kind: 'kimi-code'; config: RedactedKimiCodeConfig; state: StoredKimiCodeUpstreamState | null })
  | (SerializedUpstreamRecordBase & { kind: 'ollama'; config: RedactedOllamaConfig; manual_models: UpstreamModelConfig[]; state: StoredOllamaUpstreamState | null });

export type FullSerializedUpstreamRecord =
  | (SerializedUpstreamRecordBase & { kind: 'custom'; config: StoredCustomUpstreamConfig; manual_models: UpstreamModelConfig[]; state: null })
  | (SerializedUpstreamRecordBase & { kind: 'azure'; config: StoredAzureUpstreamConfig; manual_models: UpstreamModelConfig[]; state: null })
  | (SerializedUpstreamRecordBase & { kind: 'vertex'; config: StoredVertexUpstreamConfig; manual_models: UpstreamModelConfig[]; state: StoredVertexUpstreamState | null })
  | (SerializedUpstreamRecordBase & { kind: 'copilot'; config: StoredCopilotUpstreamConfig; state: StoredCopilotUpstreamState | null })
  | (SerializedUpstreamRecordBase & { kind: 'chatgpt'; config: StoredChatGPTUpstreamConfig; state: StoredChatGPTUpstreamState })
  | (SerializedUpstreamRecordBase & { kind: 'claude-code'; config: StoredClaudeCodeUpstreamConfig; state: StoredClaudeCodeUpstreamState })
  | (SerializedUpstreamRecordBase & { kind: 'kimi-code'; config: StoredKimiCodeUpstreamConfig; state: StoredKimiCodeUpstreamState | null })
  | (SerializedUpstreamRecordBase & { kind: 'ollama'; config: StoredOllamaUpstreamConfig; manual_models: UpstreamModelConfig[]; state: StoredOllamaUpstreamState | null });

// A blueprint is an unsaved upstream, so it carries no hue: the dashboard
// picks one distinct from the hues already in use and sends it on create.
type BlueprintUpstreamRecordBase = Omit<SerializedUpstreamRecordBase, 'hue'>;

export type BlueprintSerializedUpstreamRecord =
  | (BlueprintUpstreamRecordBase & { kind: 'custom'; config: StoredCustomUpstreamConfig; manual_models: UpstreamModelConfig[]; state: null })
  | (BlueprintUpstreamRecordBase & { kind: 'azure'; config: StoredAzureUpstreamConfig; manual_models: UpstreamModelConfig[]; state: null })
  | (BlueprintUpstreamRecordBase & { kind: 'vertex'; config: StoredVertexUpstreamConfig; manual_models: UpstreamModelConfig[]; state: null })
  | (BlueprintUpstreamRecordBase & { kind: 'copilot'; config: StoredCopilotUpstreamConfig; state: null })
  | (BlueprintUpstreamRecordBase & { kind: 'chatgpt'; config: { accounts: ChatGPTAccountIdentity[] }; state: { accounts: ChatGPTAccountCredential[] } })
  | (BlueprintUpstreamRecordBase & { kind: 'claude-code'; config: { accounts: ClaudeCodeAccountIdentity[] }; state: { accounts: ClaudeCodeAccountCredential[] } })
  | (BlueprintUpstreamRecordBase & { kind: 'kimi-code'; config: StoredKimiCodeUpstreamConfig; state: null })
  | (BlueprintUpstreamRecordBase & { kind: 'ollama'; config: StoredOllamaUpstreamConfig; manual_models: UpstreamModelConfig[]; state: null });

export interface ModelsCacheStatus {
  fetchedAt: number | null;
  lastError: { message: string; at: number } | null;
  // Entries the stored catalog would surface. Null when nothing usable is
  // cached; see `storedCatalogSize`.
  modelCount: number | null;
}

type WithResponseProjections<T> = T extends { kind: 'chatgpt' }
  ? T & { modelsCache: ModelsCacheStatus; chatgpt_quota: ChatGPTQuotaSnapshotMap | null }
  : T & { modelsCache: ModelsCacheStatus };

export type RedactedUpstreamResponse = WithResponseProjections<RedactedSerializedUpstreamRecord>;
export type FullUpstreamResponse = WithResponseProjections<FullSerializedUpstreamRecord>;
export type BlueprintUpstreamResponse = BlueprintSerializedUpstreamRecord & { modelsCache: ModelsCacheStatus };

interface DashboardUpstreamRecordBase extends SerializedUpstreamRecordBase {
  modelsCache: ModelsCacheStatus;
}

export type UpstreamRecord =
  | (DashboardUpstreamRecordBase & { kind: 'custom'; config: CustomUpstreamConfig; manual_models: UpstreamModelConfig[]; state: null })
  | (DashboardUpstreamRecordBase & { kind: 'azure'; config: AzureUpstreamConfig; manual_models: UpstreamModelConfig[]; state: null })
  | (DashboardUpstreamRecordBase & { kind: 'vertex'; config: VertexUpstreamConfig; manual_models: UpstreamModelConfig[]; state: VertexUpstreamState | StoredVertexUpstreamState | null })
  | (DashboardUpstreamRecordBase & { kind: 'copilot'; config: CopilotUpstreamConfig; state: CopilotUpstreamState | StoredCopilotUpstreamState | null })
  | (DashboardUpstreamRecordBase & { kind: 'chatgpt'; config: ChatGPTUpstreamConfig; state: ChatGPTUpstreamState; chatgpt_quota?: ChatGPTQuotaSnapshotMap | null })
  | (DashboardUpstreamRecordBase & { kind: 'claude-code'; config: ClaudeCodeUpstreamConfig; state: ClaudeCodeUpstreamState })
  | (DashboardUpstreamRecordBase & { kind: 'kimi-code'; config: KimiCodeUpstreamConfig; state: StoredKimiCodeUpstreamState | null })
  | (DashboardUpstreamRecordBase & { kind: 'ollama'; config: OllamaUpstreamConfig; manual_models: UpstreamModelConfig[]; state: StoredOllamaUpstreamState | null });

export interface ListedUpstreamModel extends UpstreamModelConfig {
  upstreamModelId: string;
  publicModelId: string;
  endpoints: ModelEndpoints;
}
