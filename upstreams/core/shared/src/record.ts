import type { UpstreamOptionOverrides } from './options.ts';
import type { ModelPrefixConfig } from '@floway-dev/protocols/common';

export const ALL_UPSTREAM_KINDS = ['copilot', 'custom', 'azure', 'vertex', 'chatgpt', 'claude-code', 'kimi-code', 'ollama'] as const;
export type UpstreamKind = typeof ALL_UPSTREAM_KINDS[number];

// `upstreams.kind` only enforces `length(kind) > 0` in SQLite, so valid
// `UpstreamKind` values are enforced in application code at every wire/DB
// boundary.
export const assertUpstreamKind = (kind: string): UpstreamKind => {
  if ((ALL_UPSTREAM_KINDS as readonly string[]).includes(kind)) return kind as UpstreamKind;
  throw new TypeError(`Invalid upstream kind: ${kind}`);
};

// Kinds whose catalog is exactly the operator's manual models: nothing is
// listed upstream, so the catalog materializes locally and never goes stale.
export const hasLocalManualCatalog = (kind: UpstreamKind): kind is 'azure' | 'vertex' =>
  kind === 'azure' || kind === 'vertex';

export const supportsManualModels = (kind: UpstreamKind): kind is 'custom' | 'azure' | 'vertex' | 'ollama' =>
  kind === 'custom' || kind === 'ollama' || hasLocalManualCatalog(kind);

// One entry in `UpstreamRecord.proxyFallbackList`. `id` is the proxy id from
// the proxies catalog or a built-in transport (`direct_fetch`,
// `direct_connect`). `colos` is an optional whitelist of location tags
// (Cloudflare colos / the Node `RUNTIME_LOCATION` env var); when set, the dial
// layer only attempts this entry from a request that landed in one of the
// listed locations. Missing means "all locations". An empty array is never
// persisted — the wire schema rejects it and the repo normalizer strips it.
export interface ProxyFallbackEntry {
  id: string;
  colos?: string[];
}

// One upstream's persisted record. `config` is a per-upstream opaque payload;
// `state` is gateway-managed runtime data.
export interface UpstreamRecord {
  id: string;
  kind: UpstreamKind;
  name: string;
  enabled: boolean;
  usageRefreshIntervalMinutes: number;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
  config: unknown;
  // Gateway-written state that can change without an operator editing config;
  // null when an upstream has no runtime state.
  state: unknown;
  optionOverrides: UpstreamOptionOverrides;
  // Model ids the operator switched off for this upstream, matched against the
  // upstream-emitted id before any model prefix is applied — so one entry hides
  // both the bare and the prefixed surface. Orthogonal to every per-model
  // metadata field and uniform across upstream kinds: a disabled id is hidden
  // from the catalog and unroutable, but its row metadata stays editable.
  // Entries may reference ids no longer present in the live model list.
  disabledPublicModelIds: string[];
  proxyFallbackList: ProxyFallbackEntry[];
  // Per-upstream model name prefix policy. `null` keeps the bare-id behavior
  // — the upstream's models are addressed and listed by bare upstream id only.
  // When set, the registry honors `addressable` and `listed` to expose /
  // accept either form (or both).
  modelPrefix: ModelPrefixConfig | null;
  // The operator-chosen badge hue, an OKLCH hue angle in degrees. Every
  // upstream carries its own; the dashboard derives the whole badge from it.
  // Wire validation lives in the control-plane Zod schema.
  hue: number;
}

// Data-plane projection of an upstream record carrying only the immutable
// fields read during request execution, dial selection, and version-fenced
// CAS/L1 caches. Request paths carry pure `UpstreamSnapshot` data while
// stateful caches/fetchers/recorders live on services.
export interface UpstreamSnapshot {
  readonly id: string;
  readonly kind: UpstreamKind;
  readonly version: number;
  readonly config: unknown;
  readonly proxyFallbackList: readonly ProxyFallbackEntry[];
}

export const toUpstreamSnapshot = (
  record: UpstreamRecord & { readonly version: number },
): UpstreamSnapshot => ({
  id: record.id,
  kind: record.kind,
  version: record.version,
  config: record.config,
  proxyFallbackList: record.proxyFallbackList,
});

export const createSnapshotConfigReader = <T>(
  kind: UpstreamKind,
  parse: (config: unknown) => T,
): ((upstream: UpstreamSnapshot) => T) => {
  const cache = new WeakMap<UpstreamSnapshot, T>();
  return upstream => {
    const cached = cache.get(upstream);
    if (cached !== undefined) return cached;
    if (upstream.kind !== kind) {
      throw new TypeError(`Expected ${kind} upstream record, got ${upstream.kind}`);
    }
    const parsed = parse(upstream.config);
    cache.set(upstream, parsed);
    return parsed;
  };
};

// Thrown when the row a write targets no longer exists. Distinct from a
// storage failure so a best-effort writer can tolerate the operator having
// deleted the upstream mid-request, while a write that must not be lost — a
// rotated refresh token — still propagates.
export class UpstreamGoneError extends Error {
  readonly upstreamId: string;

  constructor(upstreamId: string) {
    super(`Upstream ${upstreamId} disappeared before its state could be written`);
    this.name = 'UpstreamGoneError';
    this.upstreamId = upstreamId;
  }
}
