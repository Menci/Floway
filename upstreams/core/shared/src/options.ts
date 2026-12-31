// Stable schema and identities for every operator-configurable upstream and
// per-model behavior option. Pipeline stages read resolved option values
// directly from `UpstreamModel.options`; the dependency goes stage -> option,
// never the other way. The dashboard owns presentation and translated copy,
// while this package owns the option catalog, types, validators, and layer
// resolution shared across upstreams, gateway persistence, and the browser.
//
// Per-option defaults are NOT attached to `UPSTREAM_OPTION_SPECS`. Each
// upstream package owns the full opinion on every option for its own kind
// (and, when per-model differentiation matters, per-model deltas), explicitly
// assigning any shared standard values (such as
// `DEFAULT_BUDGET_TO_EFFORT_THRESHOLDS`) inside `defaultOptions`. Vendor-
// specific knowledge lives inside the owning upstream package
// (`UpstreamRegistration.defaultOptions` and each upstream's `defaults.ts`).

export const UPSTREAM_OPTION_GROUPS = [
  'general',
  'messagesAndTools',
  'openaiChatCompletions',
  'openaiResponses',
  'anthropicMessages',
  'geminiGenerateContent',
] as const;

export type UpstreamOptionGroupId = (typeof UPSTREAM_OPTION_GROUPS)[number];

export type UpstreamOptionSpec =
  | {
    readonly kind: 'boolean';
    readonly group: UpstreamOptionGroupId;
  }
  | {
    readonly kind: 'enum';
    readonly values: readonly [string, ...string[]];
    readonly group: UpstreamOptionGroupId;
  }
  | {
    readonly kind: 'number';
    readonly integer?: boolean;
    readonly min?: number;
    readonly max?: number;
    readonly group: UpstreamOptionGroupId;
  }
  | {
    readonly kind: 'string';
    readonly minLength?: number;
    readonly maxLength?: number;
    readonly group: UpstreamOptionGroupId;
  }
  | {
    readonly kind: 'presetOrString';
    readonly presets: readonly [string, ...string[]];
    readonly minLength?: number;
    readonly maxLength?: number;
    readonly integerRange?: { readonly min: number; readonly max: number };
    readonly group: UpstreamOptionGroupId;
  }
  | {
    readonly kind: 'budgetThresholds';
    readonly min: number;
    readonly max: number;
    readonly group: UpstreamOptionGroupId;
  };

export type PresetOrStringOptionValue<P extends string = string> =
  | { readonly preset: P }
  | { readonly value: string };

export interface BudgetToEffortThresholds {
  readonly lowMax: number;
  readonly mediumMax: number;
  readonly highMax: number;
}

export const DEFAULT_BUDGET_TO_EFFORT_THRESHOLDS: BudgetToEffortThresholds = Object.freeze({
  lowMax: 2048,
  mediumMax: 8192,
  highMax: 32768,
});

const optionGroup = <Group extends UpstreamOptionGroupId>(group: Group) => {
  const choice = <const Values extends readonly [string, ...string[]]>(...values: Values) =>
    ({ kind: 'enum', values, group }) as const;
  return {
    flag: () => ({ kind: 'boolean', group }) as const,
    choice,
    nativeOrShim: () => choice('native', 'shim'),
  };
};

const general = optionGroup('general');
const messages = optionGroup('messagesAndTools');
const chat = optionGroup('openaiChatCompletions');
const responses = optionGroup('openaiResponses');
const anthropic = optionGroup('anthropicMessages');
const gemini = optionGroup('geminiGenerateContent');

export const UPSTREAM_OPTION_SPECS = {
  // General
  usageCachedTokensAccounting: general.choice('auto', 'exclusive'),
  usageReasoningTokensAccounting: general.choice('auto', 'inclusive', 'exclusive'),
  stripPromptCacheKey: general.flag(),
  forceBreakPrefixCache: general.flag(),
  onClientDisconnect: general.choice('cancel', 'complete'),

  // Messages & Tools
  instructionRole: messages.choice('preserve', 'system', 'developer', 'user'),
  inlineSystem: messages.choice('keep', 'rewrite-disallowed', 'rewrite-all'),
  mergeConsecutiveSameRole: messages.flag(),
  emptyToolsToolChoiceNone: messages.flag(),
  minMaxTokens: {
    kind: 'number',
    integer: true,
    min: 0,
    max: 1_000_000,
    group: 'messagesAndTools',
  },
  budgetToEffortThresholds: {
    kind: 'budgetThresholds',
    min: 1,
    max: 10_000_000,
    group: 'messagesAndTools',
  },

  // OpenAI Chat Completions
  openaiChatCompletionsTargetProtocol: chat.choice('auto', 'anthropicMessages', 'openaiResponses', 'geminiGenerateContent'),
  openaiChatCompletionsMaxTokensParam: chat.choice('max_completion_tokens', 'max_tokens'),
  openaiChatCompletionsDisableThinkingStyle: chat.choice('effort-none', 'deepseek-thinking-disabled', 'qwen-enable-thinking-false'),
  openaiChatCompletionsContinuousUsageStats: chat.flag(),
  openaiChatCompletionsJsonSchemaFallback: chat.choice('native', 'downgrade-json-object'),
  openaiChatCompletionsStrictFieldWhitelist: chat.choice('none', 'mistral'),
  openaiChatCompletionsToolResultMedia: chat.choice('hoist-to-user', 'inline'),
  openaiChatCompletionsCustomTools: chat.nativeOrShim(),

  // OpenAI Responses
  openaiResponsesTargetProtocol: responses.choice('auto', 'anthropicMessages', 'openaiChatCompletions', 'geminiGenerateContent'),
  openaiResponsesDisableThinkingStyle: responses.choice('effort-none', 'enable-thinking-false'),
  openaiResponsesCompaction: responses.choice('native', 'native-decrypt', 'shim'),
  openaiResponsesWebSearch: responses.nativeOrShim(),
  openaiResponsesImageGeneration: responses.nativeOrShim(),
  openaiResponsesCollaboration: responses.nativeOrShim(),
  openaiResponsesCustomTools: responses.nativeOrShim(),
  openaiResponsesAgentMessages: responses.nativeOrShim(),
  openaiResponsesStandaloneToolOutput: responses.nativeOrShim(),
  openaiResponsesNullUnresolvedFunctionCallNamespace: responses.flag(),
  openaiResponsesStore: responses.choice('preserve', 'force-false'),
  openaiResponsesPersistentEffort: {
    kind: 'presetOrString',
    presets: ['off', 'default', 'highest'] as const,
    minLength: 1,
    group: 'openaiResponses',
  },

  // Anthropic Messages
  anthropicMessagesTargetProtocol: anthropic.choice('auto', 'openaiResponses', 'openaiChatCompletions', 'geminiGenerateContent'),
  anthropicMessagesWebSearch: anthropic.nativeOrShim(),
  anthropicMessagesSafeguards: anthropic.nativeOrShim(),
  anthropicMessagesStripBillingAttribution: anthropic.flag(),
  anthropicMessagesFallbackMaxTokens: {
    kind: 'presetOrString',
    presets: ['auto'] as const,
    integerRange: { min: 1, max: 1_000_000 },
    group: 'anthropicMessages',
  },

  // Gemini GenerateContent
  geminiGenerateContentTargetProtocol: gemini.choice('auto', 'openaiChatCompletions', 'anthropicMessages', 'openaiResponses'),
  geminiGenerateContentWebSearch: gemini.nativeOrShim(),
  geminiGenerateContentUrlContext: gemini.nativeOrShim(),
  geminiGenerateContentMissingThoughtSignature: gemini.choice('skip-sentinel', 'omit'),
} as const satisfies Record<string, UpstreamOptionSpec>;

export type UpstreamOptionId = keyof typeof UPSTREAM_OPTION_SPECS;

export const UPSTREAM_OPTION_IDS = Object.keys(UPSTREAM_OPTION_SPECS) as readonly UpstreamOptionId[];

type ValueOfOptionSpec<S extends UpstreamOptionSpec> =
  S extends { readonly kind: 'boolean' } ? boolean
    : S extends { readonly kind: 'enum'; readonly values: readonly (infer V extends string)[] } ? V
    : S extends { readonly kind: 'number' } ? number
    : S extends { readonly kind: 'string' } ? string
    : S extends { readonly kind: 'presetOrString'; readonly presets: readonly (infer P extends string)[] }
      ? PresetOrStringOptionValue<P>
      : S extends { readonly kind: 'budgetThresholds' }
        ? BudgetToEffortThresholds
        : never;

// Complete resolved value map for every option. Every upstream registration
// declares a full `UpstreamOptionDefaults` so adding a new option to the
// catalog is a compile-time error until every upstream decides its default.
export type UpstreamOptionValues = {
  readonly [K in UpstreamOptionId]: ValueOfOptionSpec<(typeof UPSTREAM_OPTION_SPECS)[K]>;
};

export type UpstreamOptionDefaults = UpstreamOptionValues;

// Sparse override or partial-default layer. An absent key inherits from the
// previous layer; a present key explicitly pins the option at this layer (even
// when its value matches the inherited value).
export type UpstreamOptionOverrides = {
  [K in UpstreamOptionId]?: UpstreamOptionValues[K];
};

export type UpstreamOptionScope = 'default' | 'upstream' | 'model';

export interface ResolvedUpstreamOptionValue<T> {
  readonly value: T;
  readonly source: UpstreamOptionScope;
}

export type ResolvedUpstreamOptions = {
  readonly [K in UpstreamOptionId]: ResolvedUpstreamOptionValue<UpstreamOptionValues[K]>;
};

const SORTED_OPTION_IDS = UPSTREAM_OPTION_IDS.toSorted();
const KNOWN_OPTION_IDS: ReadonlySet<string> = new Set(UPSTREAM_OPTION_IDS);

export const isKnownUpstreamOptionId = (id: string): id is UpstreamOptionId => KNOWN_OPTION_IDS.has(id);

export const describeOptionValueError = (spec: UpstreamOptionSpec, value: unknown): string | null => {
  switch (spec.kind) {
  case 'boolean':
    return typeof value === 'boolean' ? null : 'must be a boolean';
  case 'enum':
    return typeof value === 'string' && (spec.values as readonly string[]).includes(value)
      ? null
      : `must be one of ${spec.values.join(', ')}`;
  case 'number':
    if (typeof value !== 'number' || !Number.isFinite(value)) return 'must be a finite number';
    if (spec.integer === true && !Number.isInteger(value)) return 'must be an integer';
    if (spec.min !== undefined && value < spec.min) return `must be >= ${spec.min}`;
    if (spec.max !== undefined && value > spec.max) return `must be <= ${spec.max}`;
    return null;
  case 'string':
    if (typeof value !== 'string') return 'must be a string';
    if (spec.minLength !== undefined && value.length < spec.minLength) return `must be at least ${spec.minLength} characters`;
    if (spec.maxLength !== undefined && value.length > spec.maxLength) return `must be at most ${spec.maxLength} characters`;
    return null;
  case 'presetOrString': {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return `must be { preset: ${spec.presets.join(' | ')} } or { value: string }`;
    }
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    if (keys.length === 1 && keys[0] === 'preset') {
      return typeof record.preset === 'string' && (spec.presets as readonly string[]).includes(record.preset)
        ? null
        : `preset must be one of ${spec.presets.join(', ')}`;
    }
    if (keys.length === 1 && keys[0] === 'value') {
      if (typeof record.value !== 'string') return 'value must be a string';
      if (spec.integerRange !== undefined) {
        const trimmed = record.value.trim();
        if (!/^(?:0|[1-9]\d*)$/.test(trimmed)) return `value must be an integer between ${spec.integerRange.min} and ${spec.integerRange.max}`;
        const parsed = Number(trimmed);
        if (parsed < spec.integerRange.min || parsed > spec.integerRange.max) {
          return `value must be an integer between ${spec.integerRange.min} and ${spec.integerRange.max}`;
        }
        return null;
      }
      if (spec.minLength !== undefined && record.value.trim().length < spec.minLength) return `value must be at least ${spec.minLength} characters`;
      if (spec.maxLength !== undefined && record.value.length > spec.maxLength) return `value must be at most ${spec.maxLength} characters`;
      return null;
    }
    return `must be { preset: ${spec.presets.join(' | ')} } or { value: string }`;
  }
  case 'budgetThresholds': {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return 'must be { lowMax, mediumMax, highMax }';
    }
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    if (keys.length !== 3 || !('lowMax' in record) || !('mediumMax' in record) || !('highMax' in record)) {
      return 'must have exact keys lowMax, mediumMax, and highMax';
    }
    const { lowMax, mediumMax, highMax } = record;
    for (const [field, num] of [['lowMax', lowMax], ['mediumMax', mediumMax], ['highMax', highMax]] as const) {
      if (typeof num !== 'number' || !Number.isInteger(num) || num < spec.min || num > spec.max) {
        return `${field} must be an integer between ${spec.min} and ${spec.max}`;
      }
    }
    if ((lowMax as number) >= (mediumMax as number) || (mediumMax as number) >= (highMax as number)) {
      return 'must satisfy lowMax < mediumMax < highMax';
    }
    return null;
  }
  }
};

// Shared validator and canonicalizer for every untrusted option-override map
// (wire-form `parseOptionOverridesWire`, per-model `optionOverridesField`, and
// storage normalization). Rejects non-object payloads, unknown option ids, and
// values that violate their option spec; returns a copy with keys sorted
// lexicographically so equal maps round-trip to identical JSON.
export const validateOptionOverridesRecord = (
  value: unknown,
  msg: {
    readonly notObject: string;
    readonly invalidValue: (id: string, reason: string) => string;
    readonly unknownIds: (ids: readonly string[]) => string;
  },
): UpstreamOptionOverrides => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(msg.notObject);
  }
  const result: Record<string, unknown> = {};
  const unknown: string[] = [];
  for (const [id, entry] of Object.entries(value as Record<string, unknown>)) {
    if (!isKnownUpstreamOptionId(id)) {
      unknown.push(id);
      continue;
    }
    const spec: UpstreamOptionSpec = UPSTREAM_OPTION_SPECS[id];
    const reason = describeOptionValueError(spec, entry);
    if (reason !== null) throw new Error(msg.invalidValue(id, reason));
    if (spec.kind === 'presetOrString') {
      const record = entry as PresetOrStringOptionValue;
      result[id] = 'preset' in record
        ? { preset: record.preset }
        : { value: spec.integerRange !== undefined ? record.value.trim() : record.value };
    } else if (spec.kind === 'budgetThresholds') {
      const record = entry as BudgetToEffortThresholds;
      result[id] = { lowMax: record.lowMax, mediumMax: record.mediumMax, highMax: record.highMax };
    } else {
      result[id] = entry;
    }
  }
  if (unknown.length > 0) throw new Error(msg.unknownIds(unknown));
  const sorted: Record<string, unknown> = {};
  for (const id of Object.keys(result).sort()) sorted[id] = result[id];
  return sorted as UpstreamOptionOverrides;
};

export const parseOptionOverridesWire = (value: unknown): UpstreamOptionOverrides =>
  validateOptionOverridesRecord(value, {
    notObject: 'option_overrides must be an object',
    invalidValue: (id, reason) => `option_overrides.${id} ${reason}`,
    unknownIds: ids => `Unknown option_overrides ids: ${ids.join(', ')}`,
  });

export const normalizeOptionOverrides = (overrides: UpstreamOptionOverrides): UpstreamOptionOverrides =>
  validateOptionOverridesRecord(overrides, {
    notObject: 'optionOverrides must be an object',
    invalidValue: (id, reason) => `optionOverrides[${JSON.stringify(id)}] ${reason}`,
    unknownIds: ids => `Unknown optionOverrides ids: ${ids.join(', ')}`,
  });

// Canonical layer order across every upstream:
//   1. Upstream default (`UpstreamRegistration.defaultOptions`)
//   2. Operator upstream override (`UpstreamRecord.optionOverrides`)
//   3. Per-model layer — the upstream's per-model default for an auto row, or
//      the operator's `UpstreamModelConfig.optionOverrides` for a manual row.
//
// Placing per-model last lets upstream-declared technical necessities survive
// an upstream-wide operator override.
export const resolveEffectiveOptions = (
  defaults: UpstreamOptionDefaults,
  layers: readonly (UpstreamOptionOverrides | undefined)[],
): UpstreamOptionValues => {
  const resolved: Record<string, unknown> = {};
  for (const id of SORTED_OPTION_IDS) resolved[id] = defaults[id];
  for (const layer of layers) {
    if (!layer) continue;
    for (const [id, value] of Object.entries(layer)) {
      if (value !== undefined && isKnownUpstreamOptionId(id)) resolved[id] = value;
    }
  }
  return resolved as UpstreamOptionValues;
};

export const resolveUpstreamOptionsWithSource = (
  defaults: UpstreamOptionDefaults,
  layers: ReadonlyArray<{
    readonly scope: Exclude<UpstreamOptionScope, 'default'>;
    readonly overrides: UpstreamOptionOverrides | undefined;
  }>,
): ResolvedUpstreamOptions => {
  const resolved: Record<string, ResolvedUpstreamOptionValue<unknown>> = {};
  for (const id of UPSTREAM_OPTION_IDS) {
    let current: ResolvedUpstreamOptionValue<unknown> = { value: defaults[id], source: 'default' };
    for (const { scope, overrides } of layers) {
      const value = overrides?.[id];
      if (value !== undefined) current = { value, source: scope };
    }
    resolved[id] = current;
  }
  return resolved as ResolvedUpstreamOptions;
};
