import type { ModelEndpoints, ModelPrefixConfig, QuotaDisplay } from '@floway-dev/protocols/common';
import type {
  FlagDefaults,
  FlagOverrides,
  ProxyFallbackEntry,
  UpstreamKind,
  UpstreamModelConfig,
} from '@floway-dev/upstream-shared';

export interface ModelsCacheStatus {
  fetchedAt: number | null;
  lastError: { message: string; at: number } | null;
  modelCount: number | null;
}

export interface UpstreamWebRecordBase {
  id: string;
  kind: UpstreamKind;
  name: string;
  enabled: boolean;
  usage_refresh_interval_minutes: number;
  sort_order: number;
  created_at: string;
  updated_at: string;
  flag_overrides: FlagOverrides;
  flag_defaults: FlagDefaults;
  disabled_public_model_ids: string[];
  proxy_fallback_list: ProxyFallbackEntry[];
  model_prefix: ModelPrefixConfig | null;
  hue: number;
  modelsCache: ModelsCacheStatus;
  config: unknown;
  state: unknown;
  manual_models?: UpstreamModelConfig[];
}

export type CopyableUpstreamBase = Omit<UpstreamWebRecordBase, 'kind' | 'config' | 'state' | 'manual_models'>;

export interface UpstreamEditorValues<TConfig = unknown, TState = unknown> {
  name: string;
  enabled: boolean;
  usageRefreshIntervalMinutes: number;
  hue: number;
  proxyFallbackList: ProxyFallbackEntry[];
  modelPrefix: ModelPrefixConfig | null;
  disabledPublicModelIds: string[];
  flagOverrides: FlagOverrides;
  config: TConfig;
  state: TState;
  manualModels: UpstreamModelConfig[];
}

export type UpstreamPatchFn = (patch: { config?: unknown; state?: unknown }, persisted?: boolean) => void;

export interface UpstreamConfigSectionProps<TRecord extends UpstreamWebRecordBase = UpstreamWebRecordBase> {
  readonly readOnly: boolean;
  readonly record: TRecord;
  readonly onPatch: UpstreamPatchFn;
  readonly isPersisted: boolean;
  readonly buildPreviewRecord: (values: UpstreamEditorValues) => Record<string, unknown>;
}

// One signal is a reading and what the reading is of: a percentage of a window,
// or an amount that stands alone. The reading leads, because a row of them is
// scanned down the numbers.
export interface UpstreamSignal {
  key: string;
  /** Used percentage for the reading and its severity, or null for an amount. */
  percent: number | null;
  value: string;
  label: string | null;
  detail: string;
  /**
   * The upstream is refusing work right now. It is stated rather than inferred
   * from a percentage: a block and a full window are different facts, and an
   * account can be refused while every window this row shows reads low.
   */
  blocked?: boolean;
}

export type UpstreamTranslator = (key: string, options?: Record<string, unknown>) => string;

export interface UpstreamSignalBuildContext {
  readonly t: UpstreamTranslator;
  readonly locale: string;
  readonly now: number;
  readonly quotaDisplay: QuotaDisplay;
}

export type ModelValidationField =
  | 'configuration'
  | 'endpoints'
  | 'pricing'
  | 'reasoning'
  | 'rerankTarget'
  | 'decisionTarget'
  | 'upstreamModelId';

export interface ModelValidationIssue {
  field: ModelValidationField;
  message: string;
}

export const CHAT_ENDPOINT_KEYS = [
  'openaiCompletions',
  'openaiChatCompletions',
  'openaiResponses',
  'anthropicMessages',
  'geminiGenerateContent',
] as const satisfies readonly (keyof ModelEndpoints)[];

export const IMAGE_ENDPOINT_KEYS = [
  'openaiImagesGenerations',
  'openaiImagesEdits',
] as const satisfies readonly (keyof ModelEndpoints)[];

export type ChatEndpointKey = (typeof CHAT_ENDPOINT_KEYS)[number];
export type SelectableEndpointKey = ChatEndpointKey | (typeof IMAGE_ENDPOINT_KEYS)[number];

const ENDPOINT_LABELS = {
  openaiCompletions: 'OpenAI Completions',
  openaiChatCompletions: 'OpenAI Chat Completions',
  openaiResponses: 'OpenAI Responses',
  anthropicMessages: 'Anthropic Messages',
  geminiGenerateContent: 'Gemini GenerateContent',
  openaiImagesGenerations: 'OpenAI Images Generations',
  openaiImagesEdits: 'OpenAI Images Edits',
} as const satisfies Record<SelectableEndpointKey, string>;

export interface EndpointOption {
  readonly key: SelectableEndpointKey;
  readonly label: string;
}

export const endpointOptionsFor = (
  keys: readonly SelectableEndpointKey[],
): EndpointOption[] => keys.map(key => ({ key, label: ENDPOINT_LABELS[key] }));

export const configuredEndpoints = (configured: ModelEndpoints): ModelEndpoints =>
  Object.keys(configured).length ? structuredClone(configured) : { openaiChatCompletions: {} };
