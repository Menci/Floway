// Resolve a codex models catalog for a given codex client version.
//
// Strategy:
//   1. Parse `<codex-originator>/<version>` from the request user-agent
//   2. In-memory cache by version (catalog of a released codex tag is immutable)
//   3. On cache miss, fetch the matching tag from
//      `https://raw.githubusercontent.com/openai/codex/rust-v<version>/codex-rs/models-manager/models.json`
//   4. Fall back to the bundled snapshot on any failure: missing/unparseable
//      user-agent, GitHub 404 (unreleased version), network error
//
// The bundled snapshot is a frozen copy of
//   https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/models-manager/models.json
// (`rust-v0.177.3`, Apache-2.0). It is the working fallback for cold starts,
// clients running unreleased prerelease builds, and operators behind network
// egress restrictions. Refresh it whenever a newer Codex commit ships material
// changes that clients need before the next release tag contains them:
//   curl -sf https://raw.githubusercontent.com/openai/codex/<COMMIT>/codex-rs/models-manager/models.json \
//     > gateway/data-plane/src/codex/catalog/bundled.json
// then bump the commit permalink in this comment and re-audit
// `synthesized-base-instructions.ts` against the leading flagship model's
// `instructions_template` in the refreshed snapshot.

import bundledCatalog from './catalog/bundled.json' with { type: 'json' };

export interface CatalogModel {
  slug: string;
  auto_review_model_override?: string | null;
  context_window?: number | null;
  input_modalities?: string[];
  max_context_window?: number | null;
  minimal_client_version?: string | null;
  model_messages?: { instructions_template?: string | null; [key: string]: unknown } | null;
  multi_agent_version?: string | null;
  supported_reasoning_levels?: CodexReasoningLevel[];
  service_tiers?: CodexServiceTier[];
  [key: string]: unknown;
}

export interface CodexServiceTier {
  id: string;
  name: string;
  description: string;
}

export interface CodexReasoningLevel {
  effort: string;
  description: string;
}

export interface CodexCatalog {
  models: CatalogModel[];
}

export interface CodexCatalogCapabilities {
  clientVersion?: string;
  audioInput?: true;
  ultraReasoningLevel?: CodexReasoningLevel;
}

export interface CodexCatalogResolution {
  clientVersion?: string;
  catalog: CodexCatalog;
  capabilities: CodexCatalogCapabilities;
}

// Codex uses its active originator as the User-Agent product token, followed
// by the app-server build version. Current TUI requests start with `codex-tui`;
// the same formatter covers Desktop, IDE, `codex_cli_rs`, and `codex_exec`
// originators without coupling catalog resolution to one surface.
// https://github.com/openai/codex/blob/fd51e505401b7b2da958edc269e4d7280be86bd5/codex-rs/login/src/auth/default_client.rs#L159-L183
// https://github.com/openai/codex/blob/fd51e505401b7b2da958edc269e4d7280be86bd5/codex-rs/tui/src/lib.rs#L553-L574
const VERSION_FROM_USER_AGENT = /^codex[^/]*\/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)/i;

const inMemoryCache = new Map<string, CodexCatalogResolution>();

const bundled = bundledCatalog as unknown as CodexCatalog;

// A released client catalog can predate a model offered by the upstream.
// https://github.com/openai/codex/blob/rust-v0.177.0/codex-rs/models-manager/models.json
export const bundledModelBySlug: ReadonlyMap<string, CatalogModel> = new Map(bundled.models.map(model => [model.slug.toLowerCase(), model]));

// Catalog minimums name stable releases. A prerelease of the same version
// precedes the stable release, but satisfies earlier minimums.
export const meetsCodexMinimum = (version: string, minimum: string): boolean => {
  const [major, minor, patch] = version.split(/[.-]/, 3).map(Number);
  const [minMajor, minMinor, minPatch] = minimum.split('.').map(Number);
  if (major !== minMajor) return major > minMajor;
  if (minor !== minMinor) return minor > minMinor;
  return patch > minPatch || (patch === minPatch && !version.includes('-'));
};

// The exact client-version catalog establishes support for v2 Ultra semantics.
// The bundled catalog is shared across client versions and leaves this capability unset.
// https://github.com/openai/codex/blob/2deed3fb9c00c74dac3d177ea700d6fb7a94539d/codex-rs/models-manager/models.json#L19-L58
// https://github.com/openai/codex/blob/2deed3fb9c00c74dac3d177ea700d6fb7a94539d/codex-rs/core/src/session/multi_agents.rs#L39-L54
// https://github.com/openai/codex/blob/2deed3fb9c00c74dac3d177ea700d6fb7a94539d/codex-rs/core/src/client.rs#L175-L180
const capabilitiesFromExactCatalog = (catalog: CodexCatalog): CodexCatalogCapabilities => {
  for (const model of catalog.models) {
    if (model.multi_agent_version !== 'v2') continue;
    const ultraReasoningLevel = model.supported_reasoning_levels?.find(level => level.effort === 'ultra');
    if (ultraReasoningLevel !== undefined) return { ultraReasoningLevel };
  }
  return {};
};

const bundledFallback = (): CodexCatalogResolution => ({ catalog: bundled, capabilities: {} });

const parseCodexVersion = (userAgent: string | undefined): string | null =>
  userAgent?.match(VERSION_FROM_USER_AGENT)?.[1] ?? null;

export const isCodexUserAgent = (userAgent: string | undefined): boolean =>
  parseCodexVersion(userAgent) !== null;

const fetchCodexCatalog = async (version: string): Promise<CodexCatalog | null> => {
  const url = `https://raw.githubusercontent.com/openai/codex/rust-v${version}/codex-rs/models-manager/models.json`;
  const resp = await fetch(url);
  if (!resp.ok) return null;
  return (await resp.json()) as CodexCatalog;
};

export const resolveCodexCatalog = async (userAgent: string | undefined): Promise<CodexCatalogResolution> => {
  const version = parseCodexVersion(userAgent);
  if (version === null) return bundledFallback();

  const cached = inMemoryCache.get(version);
  if (cached !== undefined) return cached;

  const fetched = await fetchCodexCatalog(version).catch(() => null);
  const resolved: CodexCatalogResolution = {
    clientVersion: version,
    catalog: fetched ?? bundled,
    capabilities: fetched === null ? {} : capabilitiesFromExactCatalog(fetched),
  };
  // Older releases reject the whole catalog on an unknown InputModality.
  // https://github.com/openai/codex/compare/rust-v0.144.0...rust-v0.145.0
  if (meetsCodexMinimum(version, '0.145.0')
    || fetched?.models.some(model => model.input_modalities?.includes('audio'))) resolved.capabilities.audioInput = true;
  inMemoryCache.set(version, resolved);
  return resolved;
};
