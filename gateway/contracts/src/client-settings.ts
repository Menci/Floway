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

export const ANTHROPIC_MESSAGES_CACHE_TTL_VALUES = ['off', '5m', '1h'] as const;

export type AnthropicMessagesCacheTtl = (typeof ANTHROPIC_MESSAGES_CACHE_TTL_VALUES)[number];

export const OPENAI_CHAT_COMPLETIONS_REASONING_TEXT_FIELD_VALUES = [
  'reasoning_text',
  'reasoning_content',
  'reasoning',
] as const;

export type OpenAIChatCompletionsReasoningTextField =
  (typeof OPENAI_CHAT_COMPLETIONS_REASONING_TEXT_FIELD_VALUES)[number];

export const OPENAI_CHAT_COMPLETIONS_ROUND_TRIP_SIDECAR_VALUES = [
  'reasoning_details',
  'reasoning_opaque',
  'thinking_blocks',
  'off',
] as const;

export type OpenAIChatCompletionsRoundTripSidecar =
  (typeof OPENAI_CHAT_COMPLETIONS_ROUND_TRIP_SIDECAR_VALUES)[number];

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

const parseBoolean = (value: unknown, field: string): boolean => {
  if (typeof value !== 'boolean') throw new TypeError(`clientSettings.${field} must be a boolean`);
  return value;
};

const parseRetention = (value: unknown): number => {
  if (!isOpenAIResponsesRetentionSeconds(value)) {
    throw new TypeError(
      `clientSettings.openaiResponsesRetentionSeconds must be 0 or a whole-day integer from ${OPENAI_RESPONSES_RETENTION_MIN_SECONDS} to ${OPENAI_RESPONSES_RETENTION_MAX_SECONDS}`,
    );
  }
  return value;
};

const parseChoice = <T extends string>(choices: readonly T[]) => (value: unknown, field: string): T => {
  const choice = choices.find(candidate => candidate === value);
  if (choice === undefined) throw new TypeError(`clientSettings.${field} must be one of ${choices.join(', ')}`);
  return choice;
};

const normalizeEarlyStreamResponse = (override: EarlyStreamResponseOverride): EarlyStreamResponseOverride | undefined => {
  if (override.mode === 'all') return { mode: 'all', value: override.value };
  const protocols: Partial<Record<StreamingHttpProtocol, boolean>> = {};
  for (const protocol of STREAMING_HTTP_PROTOCOLS) {
    const value = override.protocols[protocol];
    if (value !== undefined) protocols[protocol] = value;
  }
  // An empty per-protocol map inherits the parent setting, including its mode.
  return Object.keys(protocols).length === 0 ? undefined : { mode: 'per-protocol', protocols };
};

const STREAMING_HTTP_PROTOCOL_SET: ReadonlySet<string> = new Set(STREAMING_HTTP_PROTOCOLS);

const parseEarlyStreamResponseOverride = (value: unknown): EarlyStreamResponseOverride | undefined => {
  if (!isJsonObject(value)) throw new TypeError('clientSettings.earlyStreamResponse must be an object');
  const mode = value.mode;
  if (mode === 'all') {
    for (const key of Object.keys(value)) {
      if (key !== 'mode' && key !== 'value') {
        throw new TypeError(`clientSettings.earlyStreamResponse has unknown field '${key}'`);
      }
    }
    return { mode, value: parseBoolean(value.value, 'earlyStreamResponse.value') };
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
      parsed[protocol as StreamingHttpProtocol] = parseBoolean(entry, `earlyStreamResponse.protocols.${protocol}`);
    }
    return normalizeEarlyStreamResponse({ mode, protocols: parsed });
  }
  throw new TypeError("clientSettings.earlyStreamResponse.mode must be 'all' or 'per-protocol'");
};

const scalar = <T>(initial: NoInfer<T>, parse: (value: unknown, field: string) => T) => ({ initial, parse });

// Declaration order is also the canonical order for storage and draft comparisons.
const settings = {
  randomizeUpstreams: scalar(false, parseBoolean),
  openaiResponsesRetentionSeconds: scalar(0, parseRetention),
  earlyStreamResponse: { initial: false, parse: parseEarlyStreamResponseOverride },
  streamItemSerialization: scalar('auto', parseChoice(STREAM_ITEM_SERIALIZATION_VALUES)),
  openaiResponsesPingKeepAlive: scalar(false, parseBoolean),
  anthropicMessagesCacheTtl: scalar('off', parseChoice(ANTHROPIC_MESSAGES_CACHE_TTL_VALUES)),
  anthropicMessagesSafeguardsModels: scalar([], parseModelPatternList),
  codexAutoApprovalModels: scalar([], parseModelPatternList),
  openaiChatCompletionsReasoningTextField: scalar('reasoning_text', parseChoice(OPENAI_CHAT_COMPLETIONS_REASONING_TEXT_FIELD_VALUES)),
  openaiChatCompletionsRoundTripSidecar: scalar('reasoning_details', parseChoice(OPENAI_CHAT_COMPLETIONS_ROUND_TRIP_SIDECAR_VALUES)),
  openaiChatCompletionsNormalizeSameProtocolReasoning: scalar(false, parseBoolean),
};

type Settings = typeof settings;
type Setting = keyof Settings;
const settingNames = Object.keys(settings) as Setting[];

export type ClientSettingsOverrides = {
  readonly [K in Setting]?: Exclude<ReturnType<Settings[K]['parse']>, undefined>;
};

export type ClientSettingsLayers = Readonly<Partial<Record<ClientSettingsOverrideScope, ClientSettingsOverrides>>>;

export type ResolvedClientSettings = {
  readonly [K in Setting]: K extends 'earlyStreamResponse'
    ? ResolvedProtocolOverridable<boolean, StreamingHttpProtocol>
    : ResolvedSettingValue<Settings[K]['initial']>;
};

const collectOverrides = (
  read: (name: Setting) => ClientSettingsOverrides[Setting],
): ClientSettingsOverrides => {
  const result: Partial<Record<Setting, ClientSettingsOverrides[Setting]>> = {};
  for (const name of settingNames) {
    const value = read(name);
    if (value !== undefined) result[name] = value;
  }
  return result as ClientSettingsOverrides;
};

export const normalizeClientSettingsOverrides = (overrides: ClientSettingsOverrides): ClientSettingsOverrides =>
  collectOverrides(name => {
    if (name === 'earlyStreamResponse') {
      const override = overrides[name];
      return override === undefined ? undefined : normalizeEarlyStreamResponse(override);
    }
    const value = overrides[name];
    return Array.isArray(value) ? [...value] : value;
  });

export const parseClientSettingsOverrides = (value: unknown): ClientSettingsOverrides => {
  if (!isJsonObject(value)) throw new TypeError('clientSettings must be an object');
  for (const key of Object.keys(value)) {
    if (!Object.hasOwn(settings, key)) throw new TypeError(`clientSettings has unknown field '${key}'`);
  }
  return collectOverrides(name => value[name] === undefined ? undefined : settings[name].parse(value[name], name));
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

const resolveEarlyStreamResponse = (layers: ClientSettingsLayers): ResolvedClientSettings['earlyStreamResponse'] => {
  const byProtocol = {} as Record<StreamingHttpProtocol, ResolvedSettingValue<boolean>>;
  let source: ClientSettingsScope = 'default';
  let current: EarlyStreamResponseOverride = { mode: 'all', value: settings.earlyStreamResponse.initial };
  for (const protocol of STREAMING_HTTP_PROTOCOLS) byProtocol[protocol] = { value: current.value, source };
  for (const scope of CLIENT_SETTINGS_OVERRIDE_SCOPES) {
    const override = layers[scope]?.earlyStreamResponse;
    if (override === undefined) continue;
    current = override;
    source = scope;
    for (const protocol of STREAMING_HTTP_PROTOCOLS) {
      const value = override.mode === 'all' ? override.value : override.protocols[protocol];
      if (value !== undefined) byProtocol[protocol] = { value, source };
    }
  }
  return current.mode === 'all'
    ? { mode: 'all', value: current.value, source, byProtocol }
    : { mode: 'per-protocol', source, byProtocol };
};

export const resolveClientSettings = (layers: ClientSettingsLayers): ResolvedClientSettings => {
  type Scalar = Settings[Setting]['initial'];
  const result: Partial<Record<Setting, ResolvedSettingValue<Scalar> | ResolvedClientSettings['earlyStreamResponse']>> = {};
  for (const name of settingNames) {
    if (name === 'earlyStreamResponse') {
      result[name] = resolveEarlyStreamResponse(layers);
      continue;
    }
    let source: ClientSettingsScope = 'default';
    let value = settings[name].initial;
    for (const scope of CLIENT_SETTINGS_OVERRIDE_SCOPES) {
      const override = layers[scope]?.[name];
      if (override === undefined) continue;
      source = scope;
      value = override;
    }
    result[name] = { value, source };
  }
  return result as ResolvedClientSettings;
};
