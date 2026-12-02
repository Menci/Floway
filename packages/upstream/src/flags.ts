// Stable identities for every admin-toggleable per-upstream behavior flag.
// Interceptor code references a flag by id; the dependency goes interceptor
// → flag, never the other way. The dashboard owns presentation and translated
// copy, while this package owns the ids shared by providers and persisted
// overrides.
//
// Vendor-style flags (`vendor-deepseek`, `vendor-qwen`, `vendor-mistral`) are
// mutually exclusive per model: a vendor interceptor translates the
// gateway's OpenAI-canonical request and response shape into the vendor's
// wire dialect; with no vendor flag set, behavior defaults to the OpenAI
// standard and no vendor rewrite runs.
//
// Defaults are NOT declared in this catalog. Each provider owns the
// decision of which flags default on for its own upstream (and, when
// per-model differentiation matters, per model). Vendor-specific
// knowledge lives inside the provider package that talks to that vendor. See
// `UpstreamModule.defaultFlags` in `provider.ts` for the module surface, and
// each provider package's `defaults.ts` for the per-kind constants themselves.
// Per-model deltas are provider-internal: `createXxxProvider` computes them
// once and stakes the result into `UpstreamModel.enabledFlags`.

export const OPTIONAL_FLAG_IDS = [
  'vendor-deepseek',
  'vendor-qwen',
  'vendor-mistral',
  'anthropic-messages-web-search-shim',
  'openai-responses-web-search-shim',
  'openai-responses-image-generation-shim',
  'openai-responses-compact-shim',
  'openai-responses-compact-decrypt',
  'openai-responses-collaboration-shim',
  'openai-responses-agent-message-shim',
  'openai-responses-standalone-tool-output-shim',
  'serialize-stream-items',
  'disable-reasoning-on-forced-tool-choice',
  'empty-tools-tool-choice-none',
  'openai-responses-null-unresolved-function-call-namespace',
  'rewrite-mid-conv-system-to-user',
  'rewrite-disallowed-mid-conv-system-to-user',
  'rewrite-all-system-to-user',
  'rewrite-developer-to-system',
  'rewrite-system-to-developer',
  'strip-billing-attribution',
  'strip-prompt-cache-key',
  'usage-exclusive-cached-tokens',
  'openai-responses-store-false',
] as const;

export type FlagId = (typeof OPTIONAL_FLAG_IDS)[number];

const KNOWN_IDS = new Set<string>(OPTIONAL_FLAG_IDS);

export const isKnownFlagId = (id: string): id is FlagId => KNOWN_IDS.has(id);

// A provider's full opinion on every flag: `true` = default on for this
// upstream, `false` = default off, `'unavailable'` = the flag cannot apply to
// this kind (it acts only on a protocol the kind never serves, or any value
// but off is wrong for the kind's wire contract). An unavailable flag
// resolves off, ignores every override layer, is hidden from the dashboard,
// and is rejected as an operator override. The Record shape enforces
// exhaustiveness at compile time — adding a new flag to the catalog is a type
// error until every provider decides it.
export type FlagDefault = boolean | 'unavailable';
export type FlagDefaults = Readonly<Record<FlagId, FlagDefault>>;

export const unavailableFlagIds = (defaults: FlagDefaults): FlagId[] =>
  OPTIONAL_FLAG_IDS.filter(id => defaults[id] === 'unavailable');

// Tri-state override or partial-default layer. Absent key = inherit from the
// previous layer. `true` = force-on at this layer. `false` = force-off at
// this layer (including flags seeded by earlier layers — the operator or
// per-model default explicitly opted out).
//
// Used by operator override storage (upstream-level
// `UpstreamRecord.flagOverrides`, per-model
// `UpstreamModelConfig.flagOverrides`) and by the per-model default
// deltas a provider computes inside its `create`.
export type FlagOverrides = Partial<Record<FlagId, boolean>>;

// Shape validator + canonicalizer shared by every entry point that
// takes a "flag id → boolean" map from an untrusted source
// (wire-form `parseFlagOverridesWire`, per-model
// `flagOverridesField`). Rejects non-object payloads, non-boolean
// values, and unknown flag ids; returns a copy with keys sorted
// lexicographically so equal maps round-trip to identical JSON.
// `msg` lets each caller keep its canonical operator-facing wording.
export const validateFlagOverridesRecord = (
  value: unknown,
  msg: {
    readonly notObject: string;
    readonly notBoolean: (id: string) => string;
    readonly unknownIds: (ids: readonly string[]) => string;
  },
): FlagOverrides => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(msg.notObject);
  }
  const result: Record<string, boolean> = {};
  const unknown: string[] = [];
  for (const [id, on] of Object.entries(value as Record<string, unknown>)) {
    if (typeof on !== 'boolean') throw new Error(msg.notBoolean(id));
    if (!isKnownFlagId(id)) {
      unknown.push(id);
      continue;
    }
    result[id] = on;
  }
  if (unknown.length > 0) throw new Error(msg.unknownIds(unknown));
  const sorted: FlagOverrides = {};
  for (const id of Object.keys(result).sort() as FlagId[]) sorted[id] = result[id];
  return sorted;
};

// The override layer with the kind's unavailable flags removed, i.e. the
// overrides that still take effect.
export const withoutUnavailableFlags = (overrides: FlagOverrides, defaults: FlagDefaults): FlagOverrides => {
  const result: FlagOverrides = {};
  for (const [id, on] of Object.entries(overrides) as [FlagId, boolean][]) {
    if (defaults[id] !== 'unavailable') result[id] = on;
  }
  return result;
};

export const parseFlagOverridesWire = (value: unknown): FlagOverrides =>
  validateFlagOverridesRecord(value, {
    notObject: 'flag_overrides must be an object of { flagId: boolean }',
    notBoolean: id => `flag_overrides.${id} must be a boolean`,
    unknownIds: ids => `Unknown flag_overrides ids: ${ids.join(', ')}`,
  });

// Reduce a provider's defaults and ordered override layers to the effective
// enabled set. Unavailable flags stay off whatever a layer says. Layers apply
// left-to-right; a later layer's explicit `true` re-enables a previously-off
// flag, an explicit `false` overrides any earlier `true`, and an absent key
// inherits the previous layer's decision. `undefined` layers are skipped.
//
// Canonical order across every provider:
//   1. Provider upstream default (per-kind constant, the `defaults` argument)
//   2. Operator upstream override (`UpstreamRecord.flagOverrides`)
//   3. Per-model layer — the provider's per-model default for an auto row,
//      or the operator's `UpstreamModelConfig.flagOverrides` for a manual row.
//      The row kinds are defined on `UpstreamModelConfig` in `model-config.ts`.
//
// Placing per-model last lets provider-declared technical necessities
// survive an upstream-wide operator override. Operators who genuinely
// want to opt out of a provider's per-model call switch the row to
// Manual and override there — explicit and visible in the dashboard.
// The function itself doesn't enforce this order; each provider's
// `createXxx` composes its layer list in this shape.
export const resolveEffectiveFlags = (
  defaults: FlagDefaults,
  layers: readonly (FlagOverrides | undefined)[],
): ReadonlySet<FlagId> => {
  const effective = new Set<FlagId>(OPTIONAL_FLAG_IDS.filter(id => defaults[id] === true));
  for (const layer of layers) {
    if (!layer) continue;
    for (const [id, on] of Object.entries(layer) as [FlagId, boolean][]) {
      if (defaults[id] === 'unavailable') continue;
      if (on) effective.add(id);
      else effective.delete(id);
    }
  }
  return effective;
};
