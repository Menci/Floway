import { isJsonObject } from '@floway-dev/json-shared';

export const CLIENT_SETTINGS_OVERRIDE_SCOPES = ['global', 'user', 'key'] as const;

export type ClientSettingsOverrideScope = (typeof CLIENT_SETTINGS_OVERRIDE_SCOPES)[number];

export type ClientSettingsScope = 'default' | ClientSettingsOverrideScope;

export const STREAMING_HTTP_PROTOCOLS = [
  'openaiResponses',
  'openaiChatCompletions',
  'anthropicMessages',
  'geminiGenerateContent',
  'openaiCompletions',
  'openaiAudioSpeech',
  'openaiAudioTranscriptions',
] as const;

export type StreamingHttpProtocol = (typeof STREAMING_HTTP_PROTOCOLS)[number];

export const STREAM_ITEM_SERIALIZATION_VALUES = ['auto', 'always'] as const;

export type StreamItemSerialization = (typeof STREAM_ITEM_SERIALIZATION_VALUES)[number];

const isStreamItemSerialization = (value: unknown): value is StreamItemSerialization =>
  typeof value === 'string' && (STREAM_ITEM_SERIALIZATION_VALUES as readonly string[]).includes(value);

export const ANTHROPIC_MESSAGES_CACHE_TTL_VALUES = ['off', '5m', '1h'] as const;

export type AnthropicMessagesCacheTtl = (typeof ANTHROPIC_MESSAGES_CACHE_TTL_VALUES)[number];

const isAnthropicMessagesCacheTtl = (value: unknown): value is AnthropicMessagesCacheTtl =>
  typeof value === 'string' && (ANTHROPIC_MESSAGES_CACHE_TTL_VALUES as readonly string[]).includes(value);

export const OPENAI_CHAT_COMPLETIONS_REASONING_TEXT_FIELD_VALUES = [
  'reasoning_text',
  'reasoning_content',
  'reasoning',
] as const;

export type OpenAIChatCompletionsReasoningTextField =
  (typeof OPENAI_CHAT_COMPLETIONS_REASONING_TEXT_FIELD_VALUES)[number];

const isOpenAIChatCompletionsReasoningTextField = (
  value: unknown,
): value is OpenAIChatCompletionsReasoningTextField =>
  typeof value === 'string'
  && (OPENAI_CHAT_COMPLETIONS_REASONING_TEXT_FIELD_VALUES as readonly string[]).includes(value);

export const OPENAI_CHAT_COMPLETIONS_ROUND_TRIP_SIDECAR_VALUES = [
  'reasoning_details',
  'reasoning_opaque',
  'thinking_blocks',
  'off',
] as const;

export type OpenAIChatCompletionsRoundTripSidecar =
  (typeof OPENAI_CHAT_COMPLETIONS_ROUND_TRIP_SIDECAR_VALUES)[number];

const isOpenAIChatCompletionsRoundTripSidecar = (
  value: unknown,
): value is OpenAIChatCompletionsRoundTripSidecar =>
  typeof value === 'string'
  && (OPENAI_CHAT_COMPLETIONS_ROUND_TRIP_SIDECAR_VALUES as readonly string[]).includes(value);

export const OPENAI_RESPONSES_RETENTION_STEP_SECONDS = 86_400;
export const OPENAI_RESPONSES_RETENTION_MIN_SECONDS = OPENAI_RESPONSES_RETENTION_STEP_SECONDS;
export const OPENAI_RESPONSES_RETENTION_MAX_SECONDS = 10 * 365 * OPENAI_RESPONSES_RETENTION_STEP_SECONDS;

// Codex's built-in auto-approval model slug, seeded when switching from Auto to Custom.
// https://github.com/openai/codex/blob/rust-v0.177.0/codex-rs/model-provider/src/provider.rs#L99
export const DEFAULT_CODEX_AUTO_APPROVAL_PATTERN = 'codex-auto-review';

export const isValidModelPattern = (pattern: string): boolean => {
  if (pattern.trim() === '') return false;
  try {
    new RegExp(pattern);
    new RegExp(`^(?:${pattern})$`);
    return true;
  } catch {
    return false;
  }
};

export interface ModelPatternMatch {
  readonly patternIndex: number;
  readonly modelId: string;
}

export const matchModelPattern = (
  modelIds: readonly string[],
  patterns: readonly string[],
): ModelPatternMatch | null => {
  for (let patternIndex = 0; patternIndex < patterns.length; patternIndex++) {
    const pattern = patterns[patternIndex]!;
    const fullMatch = new RegExp(`^(?:${pattern})$`);
    const modelId = modelIds.find(candidate => fullMatch.test(candidate));
    if (modelId !== undefined) return { patternIndex, modelId };
  }
  return null;
};

export const matchModelPatterns = (
  modelIds: readonly string[],
  patterns: readonly string[],
): ModelPatternMatch[] => {
  const seen = new Set<string>();
  const matches: ModelPatternMatch[] = [];
  for (let patternIndex = 0; patternIndex < patterns.length; patternIndex++) {
    const pattern = patterns[patternIndex]!;
    const fullMatch = new RegExp(`^(?:${pattern})$`);
    for (const modelId of modelIds) {
      if (seen.has(modelId) || !fullMatch.test(modelId)) continue;
      seen.add(modelId);
      matches.push({ patternIndex, modelId });
    }
  }
  return matches;
};

export const isOpenAIResponsesRetentionSeconds = (value: unknown): value is number =>
  typeof value === 'number'
  && Number.isSafeInteger(value)
  && (
    value === 0
    || (
      value >= OPENAI_RESPONSES_RETENTION_MIN_SECONDS
      && value <= OPENAI_RESPONSES_RETENTION_MAX_SECONDS
      && value % OPENAI_RESPONSES_RETENTION_STEP_SECONDS === 0
    )
  );

export type ProtocolOverridableOverride<T, P extends string> =
  | { readonly mode: 'all'; readonly value: T }
  | { readonly mode: 'per-protocol'; readonly protocols: Readonly<Partial<Record<P, T>>> };

export interface ResolvedSettingValue<T> {
  readonly value: T;
  readonly source: ClientSettingsScope;
}

export type ResolvedProtocolOverridable<T, P extends string> =
  | {
    readonly mode: 'all';
    readonly value: T;
    readonly source: ClientSettingsScope;
    readonly byProtocol: Readonly<Record<P, ResolvedSettingValue<T>>>;
  }
  | {
    readonly mode: 'per-protocol';
    readonly source: ClientSettingsScope;
    readonly byProtocol: Readonly<Record<P, ResolvedSettingValue<T>>>;
  };

export type EarlyStreamResponseOverride = ProtocolOverridableOverride<boolean, StreamingHttpProtocol>;

export interface ClientSettingsOverrides {
  readonly randomizeUpstreams?: boolean;
  readonly openaiResponsesRetentionSeconds?: number;
  readonly earlyStreamResponse?: EarlyStreamResponseOverride;
  readonly streamItemSerialization?: StreamItemSerialization;
  readonly openaiResponsesPingKeepAlive?: boolean;
  readonly anthropicMessagesCacheTtl?: AnthropicMessagesCacheTtl;
  readonly anthropicMessagesSafeguardsModels?: readonly string[];
  readonly codexAutoApprovalModels?: readonly string[];
  readonly openaiChatCompletionsReasoningTextField?: OpenAIChatCompletionsReasoningTextField;
  readonly openaiChatCompletionsRoundTripSidecar?: OpenAIChatCompletionsRoundTripSidecar;
  readonly openaiChatCompletionsNormalizeSameProtocolReasoning?: boolean;
}

const DEFAULT_CLIENT_SETTINGS = {
  randomizeUpstreams: false,
  openaiResponsesRetentionSeconds: 0,
  earlyStreamResponse: false,
  streamItemSerialization: 'auto',
  openaiResponsesPingKeepAlive: false,
  anthropicMessagesCacheTtl: 'off',
  anthropicMessagesSafeguardsModels: [] as readonly string[],
  codexAutoApprovalModels: [] as readonly string[],
  openaiChatCompletionsReasoningTextField: 'reasoning_text',
  openaiChatCompletionsRoundTripSidecar: 'reasoning_details',
  openaiChatCompletionsNormalizeSameProtocolReasoning: false,
} as const;

export interface ResolvedClientSettings {
  readonly randomizeUpstreams: ResolvedSettingValue<boolean>;
  readonly openaiResponsesRetentionSeconds: ResolvedSettingValue<number>;
  readonly earlyStreamResponse: ResolvedProtocolOverridable<boolean, StreamingHttpProtocol>;
  readonly streamItemSerialization: ResolvedSettingValue<StreamItemSerialization>;
  readonly openaiResponsesPingKeepAlive: ResolvedSettingValue<boolean>;
  readonly anthropicMessagesCacheTtl: ResolvedSettingValue<AnthropicMessagesCacheTtl>;
  readonly anthropicMessagesSafeguardsModels: ResolvedSettingValue<readonly string[]>;
  readonly codexAutoApprovalModels: ResolvedSettingValue<readonly string[]>;
  readonly openaiChatCompletionsReasoningTextField: ResolvedSettingValue<OpenAIChatCompletionsReasoningTextField>;
  readonly openaiChatCompletionsRoundTripSidecar: ResolvedSettingValue<OpenAIChatCompletionsRoundTripSidecar>;
  readonly openaiChatCompletionsNormalizeSameProtocolReasoning: ResolvedSettingValue<boolean>;
}

export interface ClientSettingsLayers {
  readonly global?: ClientSettingsOverrides;
  readonly user?: ClientSettingsOverrides;
  readonly key?: ClientSettingsOverrides;
}

const STREAMING_HTTP_PROTOCOL_SET: ReadonlySet<string> = new Set(STREAMING_HTTP_PROTOCOLS);

const KNOWN_CLIENT_SETTINGS_KEYS: ReadonlySet<string> = new Set(Object.keys(DEFAULT_CLIENT_SETTINGS));

const resolveScalarOverridable = <T>(
  defaultValue: T,
  layers: ReadonlyArray<{
    readonly scope: ClientSettingsOverrideScope;
    readonly override: T | undefined;
  }>,
): ResolvedSettingValue<T> => {
  let current: ResolvedSettingValue<T> = { value: defaultValue, source: 'default' };
  for (const { scope, override } of layers) {
    if (override !== undefined) current = { value: override, source: scope };
  }
  return current;
};

const resolveProtocolOverridable = <T, P extends string>(
  protocols: readonly P[],
  defaultValue: T,
  layers: ReadonlyArray<{
    readonly scope: ClientSettingsOverrideScope;
    readonly override: ProtocolOverridableOverride<T, P> | undefined;
  }>,
): ResolvedProtocolOverridable<T, P> => {
  const makeUniform = (value: T, source: ClientSettingsScope): ResolvedProtocolOverridable<T, P> => {
    const byProtocol = {} as Record<P, ResolvedSettingValue<T>>;
    for (const protocol of protocols) byProtocol[protocol] = { value, source };
    return { mode: 'all', value, source, byProtocol };
  };

  let current = makeUniform(defaultValue, 'default');
  for (const { scope, override } of layers) {
    if (override === undefined) continue;
    if (override.mode === 'all') {
      current = makeUniform(override.value, scope);
      continue;
    }
    const nextByProtocol = {} as Record<P, ResolvedSettingValue<T>>;
    for (const protocol of protocols) {
      const protocolValue = override.protocols[protocol];
      nextByProtocol[protocol] = protocolValue !== undefined
        ? { value: protocolValue, source: scope }
        : current.byProtocol[protocol];
    }
    current = {
      mode: 'per-protocol',
      source: scope,
      byProtocol: nextByProtocol,
    };
  }
  return current;
};

const normalizeProtocolOverridableOverride = <T, P extends string>(
  protocols: readonly P[],
  override: ProtocolOverridableOverride<T, P> | undefined,
): ProtocolOverridableOverride<T, P> | undefined => {
  if (override === undefined) return undefined;
  if (override.mode === 'all') return { mode: 'all', value: override.value };
  const normalized: Partial<Record<P, T>> = {};
  let hasEntry = false;
  for (const protocol of protocols) {
    const value = override.protocols[protocol];
    if (value !== undefined) {
      normalized[protocol] = value;
      hasEntry = true;
    }
  }
  // An empty per-protocol map overrides nothing and collapses back to inherit.
  return hasEntry ? { mode: 'per-protocol', protocols: normalized } : undefined;
};

export const normalizeClientSettingsOverrides = (
  overrides: ClientSettingsOverrides,
): ClientSettingsOverrides => {
  const earlyStreamResponse = normalizeProtocolOverridableOverride(
    STREAMING_HTTP_PROTOCOLS,
    overrides.earlyStreamResponse,
  );
  return {
    ...(overrides.randomizeUpstreams !== undefined ? { randomizeUpstreams: overrides.randomizeUpstreams } : {}),
    ...(overrides.openaiResponsesRetentionSeconds !== undefined
      ? { openaiResponsesRetentionSeconds: overrides.openaiResponsesRetentionSeconds }
      : {}),
    ...(earlyStreamResponse !== undefined ? { earlyStreamResponse } : {}),
    ...(overrides.streamItemSerialization !== undefined
      ? { streamItemSerialization: overrides.streamItemSerialization }
      : {}),
    ...(overrides.openaiResponsesPingKeepAlive !== undefined
      ? { openaiResponsesPingKeepAlive: overrides.openaiResponsesPingKeepAlive }
      : {}),
    ...(overrides.anthropicMessagesCacheTtl !== undefined
      ? { anthropicMessagesCacheTtl: overrides.anthropicMessagesCacheTtl }
      : {}),
    ...(overrides.anthropicMessagesSafeguardsModels !== undefined
      ? { anthropicMessagesSafeguardsModels: [...overrides.anthropicMessagesSafeguardsModels] }
      : {}),
    ...(overrides.codexAutoApprovalModels !== undefined
      ? { codexAutoApprovalModels: [...overrides.codexAutoApprovalModels] }
      : {}),
    ...(overrides.openaiChatCompletionsReasoningTextField !== undefined
      ? { openaiChatCompletionsReasoningTextField: overrides.openaiChatCompletionsReasoningTextField }
      : {}),
    ...(overrides.openaiChatCompletionsRoundTripSidecar !== undefined
      ? { openaiChatCompletionsRoundTripSidecar: overrides.openaiChatCompletionsRoundTripSidecar }
      : {}),
    ...(overrides.openaiChatCompletionsNormalizeSameProtocolReasoning !== undefined
      ? { openaiChatCompletionsNormalizeSameProtocolReasoning: overrides.openaiChatCompletionsNormalizeSameProtocolReasoning }
      : {}),
  };
};

const parseModelPatternList = (value: unknown, field: string): readonly string[] => {
  if (!Array.isArray(value)) {
    throw new TypeError(`clientSettings.${field} must be an array`);
  }
  const parsedPatterns: string[] = [];
  for (let index = 0; index < value.length; index++) {
    const pattern: unknown = value[index];
    if (typeof pattern !== 'string' || !isValidModelPattern(pattern)) {
      throw new TypeError(`clientSettings.${field}[${index}] must be a non-empty regular expression`);
    }
    parsedPatterns.push(pattern);
  }
  return parsedPatterns;
};

const parseEarlyStreamResponseOverride = (value: unknown): EarlyStreamResponseOverride | undefined => {
  if (value === undefined) return undefined;
  if (!isJsonObject(value)) throw new TypeError('clientSettings.earlyStreamResponse must be an object');
  const mode = value.mode;
  if (mode === 'all') {
    for (const key of Object.keys(value)) {
      if (key !== 'mode' && key !== 'value') {
        throw new TypeError(`clientSettings.earlyStreamResponse has unknown field '${key}'`);
      }
    }
    if (typeof value.value !== 'boolean') {
      throw new TypeError('clientSettings.earlyStreamResponse.value must be a boolean');
    }
    return { mode: 'all', value: value.value };
  }
  if (mode === 'per-protocol') {
    for (const key of Object.keys(value)) {
      if (key !== 'mode' && key !== 'protocols') {
        throw new TypeError(`clientSettings.earlyStreamResponse has unknown field '${key}'`);
      }
    }
    if (!isJsonObject(value.protocols)) {
      throw new TypeError('clientSettings.earlyStreamResponse.protocols must be an object');
    }
    const parsed: Partial<Record<StreamingHttpProtocol, boolean>> = {};
    for (const [protocol, entry] of Object.entries(value.protocols)) {
      if (!STREAMING_HTTP_PROTOCOL_SET.has(protocol)) {
        throw new TypeError(`clientSettings.earlyStreamResponse.protocols has unknown protocol '${protocol}'`);
      }
      if (typeof entry !== 'boolean') {
        throw new TypeError(`clientSettings.earlyStreamResponse.protocols.${protocol} must be a boolean`);
      }
      parsed[protocol as StreamingHttpProtocol] = entry;
    }
    return normalizeProtocolOverridableOverride(STREAMING_HTTP_PROTOCOLS, { mode: 'per-protocol', protocols: parsed });
  }
  throw new TypeError("clientSettings.earlyStreamResponse.mode must be 'all' or 'per-protocol'");
};

export const parseClientSettingsOverrides = (value: unknown): ClientSettingsOverrides => {
  if (!isJsonObject(value)) throw new TypeError('clientSettings must be an object');
  for (const key of Object.keys(value)) {
    if (!KNOWN_CLIENT_SETTINGS_KEYS.has(key)) {
      throw new TypeError(`clientSettings has unknown field '${key}'`);
    }
  }
  let randomizeUpstreams: boolean | undefined;
  if (value.randomizeUpstreams !== undefined) {
    if (typeof value.randomizeUpstreams !== 'boolean') {
      throw new TypeError('clientSettings.randomizeUpstreams must be a boolean');
    }
    randomizeUpstreams = value.randomizeUpstreams;
  }
  let openaiResponsesRetentionSeconds: number | undefined;
  if (value.openaiResponsesRetentionSeconds !== undefined) {
    if (!isOpenAIResponsesRetentionSeconds(value.openaiResponsesRetentionSeconds)) {
      throw new TypeError(
        `clientSettings.openaiResponsesRetentionSeconds must be 0 or a whole-day integer from ${OPENAI_RESPONSES_RETENTION_MIN_SECONDS} to ${OPENAI_RESPONSES_RETENTION_MAX_SECONDS}`,
      );
    }
    openaiResponsesRetentionSeconds = value.openaiResponsesRetentionSeconds;
  }
  const earlyStreamResponse = parseEarlyStreamResponseOverride(value.earlyStreamResponse);
  let streamItemSerialization: StreamItemSerialization | undefined;
  if (value.streamItemSerialization !== undefined) {
    if (!isStreamItemSerialization(value.streamItemSerialization)) {
      throw new TypeError(
        `clientSettings.streamItemSerialization must be one of ${STREAM_ITEM_SERIALIZATION_VALUES.join(', ')}`,
      );
    }
    streamItemSerialization = value.streamItemSerialization;
  }
  let openaiResponsesPingKeepAlive: boolean | undefined;
  if (value.openaiResponsesPingKeepAlive !== undefined) {
    if (typeof value.openaiResponsesPingKeepAlive !== 'boolean') {
      throw new TypeError('clientSettings.openaiResponsesPingKeepAlive must be a boolean');
    }
    openaiResponsesPingKeepAlive = value.openaiResponsesPingKeepAlive;
  }
  let anthropicMessagesCacheTtl: AnthropicMessagesCacheTtl | undefined;
  if (value.anthropicMessagesCacheTtl !== undefined) {
    if (!isAnthropicMessagesCacheTtl(value.anthropicMessagesCacheTtl)) {
      throw new TypeError(
        `clientSettings.anthropicMessagesCacheTtl must be one of ${ANTHROPIC_MESSAGES_CACHE_TTL_VALUES.join(', ')}`,
      );
    }
    anthropicMessagesCacheTtl = value.anthropicMessagesCacheTtl;
  }
  const anthropicMessagesSafeguardsModels = value.anthropicMessagesSafeguardsModels === undefined
    ? undefined
    : parseModelPatternList(value.anthropicMessagesSafeguardsModels, 'anthropicMessagesSafeguardsModels');
  const codexAutoApprovalModels = value.codexAutoApprovalModels === undefined
    ? undefined
    : parseModelPatternList(value.codexAutoApprovalModels, 'codexAutoApprovalModels');
  let openaiChatCompletionsReasoningTextField: OpenAIChatCompletionsReasoningTextField | undefined;
  if (value.openaiChatCompletionsReasoningTextField !== undefined) {
    if (!isOpenAIChatCompletionsReasoningTextField(value.openaiChatCompletionsReasoningTextField)) {
      throw new TypeError(
        `clientSettings.openaiChatCompletionsReasoningTextField must be one of ${OPENAI_CHAT_COMPLETIONS_REASONING_TEXT_FIELD_VALUES.join(', ')}`,
      );
    }
    openaiChatCompletionsReasoningTextField = value.openaiChatCompletionsReasoningTextField;
  }
  let openaiChatCompletionsRoundTripSidecar: OpenAIChatCompletionsRoundTripSidecar | undefined;
  if (value.openaiChatCompletionsRoundTripSidecar !== undefined) {
    if (!isOpenAIChatCompletionsRoundTripSidecar(value.openaiChatCompletionsRoundTripSidecar)) {
      throw new TypeError(
        `clientSettings.openaiChatCompletionsRoundTripSidecar must be one of ${OPENAI_CHAT_COMPLETIONS_ROUND_TRIP_SIDECAR_VALUES.join(', ')}`,
      );
    }
    openaiChatCompletionsRoundTripSidecar = value.openaiChatCompletionsRoundTripSidecar;
  }
  let openaiChatCompletionsNormalizeSameProtocolReasoning: boolean | undefined;
  if (value.openaiChatCompletionsNormalizeSameProtocolReasoning !== undefined) {
    if (typeof value.openaiChatCompletionsNormalizeSameProtocolReasoning !== 'boolean') {
      throw new TypeError('clientSettings.openaiChatCompletionsNormalizeSameProtocolReasoning must be a boolean');
    }
    openaiChatCompletionsNormalizeSameProtocolReasoning = value.openaiChatCompletionsNormalizeSameProtocolReasoning;
  }
  return {
    ...(randomizeUpstreams !== undefined ? { randomizeUpstreams } : {}),
    ...(openaiResponsesRetentionSeconds !== undefined ? { openaiResponsesRetentionSeconds } : {}),
    ...(earlyStreamResponse !== undefined ? { earlyStreamResponse } : {}),
    ...(streamItemSerialization !== undefined ? { streamItemSerialization } : {}),
    ...(openaiResponsesPingKeepAlive !== undefined ? { openaiResponsesPingKeepAlive } : {}),
    ...(anthropicMessagesCacheTtl !== undefined ? { anthropicMessagesCacheTtl } : {}),
    ...(anthropicMessagesSafeguardsModels !== undefined ? { anthropicMessagesSafeguardsModels } : {}),
    ...(codexAutoApprovalModels !== undefined ? { codexAutoApprovalModels } : {}),
    ...(openaiChatCompletionsReasoningTextField !== undefined
      ? { openaiChatCompletionsReasoningTextField }
      : {}),
    ...(openaiChatCompletionsRoundTripSidecar !== undefined
      ? { openaiChatCompletionsRoundTripSidecar }
      : {}),
    ...(openaiChatCompletionsNormalizeSameProtocolReasoning !== undefined
      ? { openaiChatCompletionsNormalizeSameProtocolReasoning }
      : {}),
  };
};

export const serializeClientSettingsOverrides = (overrides: ClientSettingsOverrides): string | null => {
  const normalized = normalizeClientSettingsOverrides(overrides);
  return Object.keys(normalized).length === 0 ? null : JSON.stringify(normalized);
};

export const parseStoredClientSettingsOverrides = (raw: string, context: string): ClientSettingsOverrides => {
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch (cause) {
    throw new TypeError(`${context}: clientSettings is not valid JSON`, { cause });
  }
  try {
    return parseClientSettingsOverrides(value);
  } catch (cause) {
    throw new TypeError(`${context}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
};

export const resolveClientSettings = (layers: ClientSettingsLayers): ResolvedClientSettings => ({
  randomizeUpstreams: resolveScalarOverridable(
    DEFAULT_CLIENT_SETTINGS.randomizeUpstreams,
    [
      { scope: 'global', override: layers.global?.randomizeUpstreams },
      { scope: 'user', override: layers.user?.randomizeUpstreams },
      { scope: 'key', override: layers.key?.randomizeUpstreams },
    ],
  ),
  openaiResponsesRetentionSeconds: resolveScalarOverridable(
    DEFAULT_CLIENT_SETTINGS.openaiResponsesRetentionSeconds,
    [
      { scope: 'global', override: layers.global?.openaiResponsesRetentionSeconds },
      { scope: 'user', override: layers.user?.openaiResponsesRetentionSeconds },
      { scope: 'key', override: layers.key?.openaiResponsesRetentionSeconds },
    ],
  ),
  earlyStreamResponse: resolveProtocolOverridable(
    STREAMING_HTTP_PROTOCOLS,
    DEFAULT_CLIENT_SETTINGS.earlyStreamResponse,
    [
      { scope: 'global', override: layers.global?.earlyStreamResponse },
      { scope: 'user', override: layers.user?.earlyStreamResponse },
      { scope: 'key', override: layers.key?.earlyStreamResponse },
    ],
  ),
  streamItemSerialization: resolveScalarOverridable(
    DEFAULT_CLIENT_SETTINGS.streamItemSerialization,
    [
      { scope: 'global', override: layers.global?.streamItemSerialization },
      { scope: 'user', override: layers.user?.streamItemSerialization },
      { scope: 'key', override: layers.key?.streamItemSerialization },
    ],
  ),
  openaiResponsesPingKeepAlive: resolveScalarOverridable(
    DEFAULT_CLIENT_SETTINGS.openaiResponsesPingKeepAlive,
    [
      { scope: 'global', override: layers.global?.openaiResponsesPingKeepAlive },
      { scope: 'user', override: layers.user?.openaiResponsesPingKeepAlive },
      { scope: 'key', override: layers.key?.openaiResponsesPingKeepAlive },
    ],
  ),
  anthropicMessagesCacheTtl: resolveScalarOverridable(
    DEFAULT_CLIENT_SETTINGS.anthropicMessagesCacheTtl,
    [
      { scope: 'global', override: layers.global?.anthropicMessagesCacheTtl },
      { scope: 'user', override: layers.user?.anthropicMessagesCacheTtl },
      { scope: 'key', override: layers.key?.anthropicMessagesCacheTtl },
    ],
  ),
  anthropicMessagesSafeguardsModels: resolveScalarOverridable(
    DEFAULT_CLIENT_SETTINGS.anthropicMessagesSafeguardsModels,
    [
      { scope: 'global', override: layers.global?.anthropicMessagesSafeguardsModels },
      { scope: 'user', override: layers.user?.anthropicMessagesSafeguardsModels },
      { scope: 'key', override: layers.key?.anthropicMessagesSafeguardsModels },
    ],
  ),
  codexAutoApprovalModels: resolveScalarOverridable(
    DEFAULT_CLIENT_SETTINGS.codexAutoApprovalModels,
    [
      { scope: 'global', override: layers.global?.codexAutoApprovalModels },
      { scope: 'user', override: layers.user?.codexAutoApprovalModels },
      { scope: 'key', override: layers.key?.codexAutoApprovalModels },
    ],
  ),
  openaiChatCompletionsReasoningTextField: resolveScalarOverridable(
    DEFAULT_CLIENT_SETTINGS.openaiChatCompletionsReasoningTextField,
    [
      { scope: 'global', override: layers.global?.openaiChatCompletionsReasoningTextField },
      { scope: 'user', override: layers.user?.openaiChatCompletionsReasoningTextField },
      { scope: 'key', override: layers.key?.openaiChatCompletionsReasoningTextField },
    ],
  ),
  openaiChatCompletionsRoundTripSidecar: resolveScalarOverridable(
    DEFAULT_CLIENT_SETTINGS.openaiChatCompletionsRoundTripSidecar,
    [
      { scope: 'global', override: layers.global?.openaiChatCompletionsRoundTripSidecar },
      { scope: 'user', override: layers.user?.openaiChatCompletionsRoundTripSidecar },
      { scope: 'key', override: layers.key?.openaiChatCompletionsRoundTripSidecar },
    ],
  ),
  openaiChatCompletionsNormalizeSameProtocolReasoning: resolveScalarOverridable(
    DEFAULT_CLIENT_SETTINGS.openaiChatCompletionsNormalizeSameProtocolReasoning,
    [
      { scope: 'global', override: layers.global?.openaiChatCompletionsNormalizeSameProtocolReasoning },
      { scope: 'user', override: layers.user?.openaiChatCompletionsNormalizeSameProtocolReasoning },
      { scope: 'key', override: layers.key?.openaiChatCompletionsNormalizeSameProtocolReasoning },
    ],
  ),
});
