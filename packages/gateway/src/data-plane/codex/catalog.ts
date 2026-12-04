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
//   https://github.com/openai/codex/blob/b1e72963c3b71a9265a551e54beff078384efed9/codex-rs/models-manager/models.json
// (Apache-2.0). It is the working fallback for cold starts, clients running
// unreleased prerelease builds, and operators behind network egress
// restrictions. Refresh it whenever a newer Codex commit ships material
// changes that clients need before the next release tag contains them:
//   curl -sf https://raw.githubusercontent.com/openai/codex/<COMMIT>/codex-rs/models-manager/models.json \
//     > packages/gateway/src/data-plane/codex/catalog/bundled.json
// then bump the commit permalink in this comment to match.

import bundledCatalog from './catalog/bundled.json' with { type: 'json' };

export interface CatalogModel {
  slug: string;
  base_instructions?: string;
  context_window?: number | null;
  input_modalities?: string[];
  max_context_window?: number | null;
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
  audioInput?: true;
  omitBaseInstructions?: true;
  ultraReasoningLevel?: CodexReasoningLevel;
}

export interface CodexCatalogResolution {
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

const codexVersionAtLeast = (version: string, minMajor: number, minMinor: number, minPatch = 0): boolean => {
  const [major, minor, patch] = version.split(/[.-]/, 3).map(Number);
  if (major !== minMajor) return major > minMajor;
  if (minor !== minMinor) return minor > minMinor;
  if (patch !== minPatch) return patch > minPatch;
  return !version.includes('-');
};

export const resolveCodexCatalog = async (userAgent: string | undefined): Promise<CodexCatalogResolution> => {
  const version = parseCodexVersion(userAgent);
  if (version === null) return bundledFallback();

  const cached = inMemoryCache.get(version);
  if (cached !== undefined) return cached;

  const fetched = await fetchCodexCatalog(version).catch(() => null);
  const resolved = fetched === null
    ? bundledFallback()
    : { catalog: fetched, capabilities: capabilitiesFromExactCatalog(fetched) };
  // Older releases reject the whole catalog on an unknown InputModality.
  // https://github.com/openai/codex/compare/rust-v0.144.0...rust-v0.145.0
  if (codexVersionAtLeast(version, 0, 145)
    || fetched?.models.some(model => model.input_modalities?.includes('audio'))) resolved.capabilities.audioInput = true;
  // Older releases require top-level `base_instructions: String` on every
  // ModelInfo; starting in 0.147.0 it is optional and ignored whenever
  // `model_messages.instructions_template` is present.
  // https://github.com/openai/codex/compare/rust-v0.146.1...rust-v0.147.0
  // https://github.com/openai/codex/blob/df72fdb415ee7d21b19aaf3d0e8f30101273273d/codex-rs/protocol/src/openai_models.rs#L633-L685
  if (codexVersionAtLeast(version, 0, 147)
    || (fetched !== null && fetched.models.length > 0 && fetched.models.every(model => !Object.hasOwn(model, 'base_instructions')))) {
    resolved.capabilities.omitBaseInstructions = true;
  }
  inMemoryCache.set(version, resolved);
  return resolved;
};
