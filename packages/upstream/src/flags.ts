// Stable identities for every admin-toggleable per-upstream behavior flag.
// Pipeline stages reference a flag by id; the dependency goes stage → flag,
// never the other way. The dashboard owns presentation and translated
// copy, while this package owns the ids shared by upstreams and persisted
// overrides.
//
// Vendor-style flags (`vendor-deepseek`, `vendor-qwen`, `vendor-mistral`) are
// mutually exclusive per model: a vendor normalization stage translates the
// gateway's OpenAI-canonical request and response shape into the vendor's
// wire dialect; with no vendor flag set, behavior defaults to the OpenAI
// standard and no vendor rewrite runs.
//
// Defaults are NOT declared in this catalog. Each upstream owns the
// decision of which flags default on for its own kind (and, when
// per-model differentiation matters, per model). Vendor-specific
// knowledge lives inside the upstream package that talks to that vendor. See
// `UpstreamRegistration.defaultFlags` for the registration surface, and each upstream
// package's `defaults.ts` for the per-kind constants themselves. Per-model
// deltas are computed by each upstream and stored in
// `UpstreamModel.enabledFlags`.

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
  'openai-responses-custom-tool-shim',
  'openai-responses-agent-message-shim',
  'openai-responses-standalone-tool-output-shim',
  'serialize-stream-items',
  'disable-reasoning-on-forced-tool-choice',
  'empty-tools-tool-choice-none',
  'openai-responses-null-unresolved-function-call-namespace',
  'rewrite-mid-conv-system-to-user',
  'rewrite-disallowed-mid-conv-system-to-user',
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

// An upstream's full opinion on every flag: `true` = default on for this
// upstream, `false` = default off. The Record shape enforces exhaustiveness
// at compile time — adding a new flag to the catalog is a type error until
// every upstream decides its default.
export type FlagDefaults = Readonly<Record<FlagId, boolean>>;

// Tri-state override or partial-default layer. Absent key = inherit from the
// previous layer. `true` = force-on at this layer. `false` = force-off at
// this layer (including flags seeded by earlier layers — the operator or
// per-model default explicitly opted out).
//
// Used by operator override storage (upstream-level
// `UpstreamRecord.flagOverrides`, per-model
// `UpstreamModelConfig.flagOverrides`) and by the per-model default
// deltas an upstream computes inside `getModels`.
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

export const parseFlagOverridesWire = (value: unknown): FlagOverrides =>
  validateFlagOverridesRecord(value, {
    notObject: 'flag_overrides must be an object of { flagId: boolean }',
    notBoolean: id => `flag_overrides.${id} must be a boolean`,
    unknownIds: ids => `Unknown flag_overrides ids: ${ids.join(', ')}`,
  });

// Reduce ordered flag layers to the deterministic, sorted, deduplicated list of
// effective enabled flags. Layers apply left-to-right; a later layer's explicit
// `true` re-enables a previously-off flag, an explicit `false` overrides any
// earlier `true`, and an absent key inherits the previous layer's decision.
// `undefined` layers are skipped.
//
// Canonical layer order across every upstream:
//   1. Upstream default (per-kind constant)
//   2. Operator upstream override (`UpstreamRecord.flagOverrides`)
//   3. Per-model layer — the upstream's per-model default for an auto row,
//      or the operator's `UpstreamModelConfig.flagOverrides` for a manual row.
//      The row kinds are defined on `UpstreamModelConfig` in `model-config.ts`.
//
// Placing per-model last lets upstream-declared technical necessities
// survive an upstream-wide operator override. Operators who genuinely
// want to opt out of an upstream's per-model call switch the row to
// Manual and override there — explicit and visible in the dashboard.
export const resolveEffectiveFlags = (
  layers: readonly (FlagOverrides | undefined)[],
): readonly FlagId[] => {
  const effective = new Set<FlagId>();
  for (const layer of layers) {
    if (!layer) continue;
    for (const [id, on] of Object.entries(layer) as [FlagId, boolean][]) {
      if (on) effective.add(id);
      else effective.delete(id);
    }
  }
  return [...effective].sort();
};

export const hasFlag = (
  target: { readonly enabledFlags: readonly FlagId[] } | readonly FlagId[],
  flag: FlagId,
): boolean => ('enabledFlags' in target ? target.enabledFlags : target).includes(flag);
