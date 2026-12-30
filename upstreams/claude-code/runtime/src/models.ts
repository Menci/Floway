// The Claude Code OAuth bearer accepts the standard Anthropic /v1/models
// endpoint. We refresh the catalog from there on every dispatcher poll so
// the gateway surfaces exactly the models Anthropic exposes to the
// subscription's tier — sonnet / opus 4.5, opus 4.6+, fable-5, etc. —
// without a per-release code bump.
//
// Two id shapes coexist on the wire today. Pre-4.6 models (4.5 / 4.1)
// return with a `-YYYYMMDD` date suffix; their public alias is the
// de-dated form (`claude-sonnet-4-5-20250929` → `claude-sonnet-4-5`).
// 4.6+ and Fable 5+ return with the alias already (no date),
// so the alias derivation is the identity. The catalog id we publish is
// always the alias; the original /v1/models id rides on
// `upstreamData.upstreamModelId` for the wire fetch in `fetch.ts`.

import { ensureClaudeCodeAccessToken } from './access-token.ts';
import { assertClaudeCodeUpstreamRecord } from './config.ts';
import { CLAUDE_CODE_DEFAULT_OPTIONS } from './defaults.ts';
import { pricingForClaudeCodePublicModelId } from './pricing.ts';
import type { Fetcher } from '@floway-dev/http';
import {
  resolveEffectiveOptions,
  UpstreamModelsUnavailableError,
  type GenerationModelInfo,
  type UpstreamGetModelsOptions,
  type UpstreamModel,
  type UpstreamOptionValues,
  type UpstreamRecord,
} from '@floway-dev/upstream';
import { CLAUDE_CODE_HEADERS_SONNET_OPUS } from '@floway-dev/upstream/client-profiles';
import { assertClaudeCodeUpstreamState } from '@floway-dev/upstream-claude-code-shared';

export interface ClaudeCodeUpstreamData {
  readonly upstreamModelId: string;
}

const ANTHROPIC_MODELS_ENDPOINT = 'https://api.anthropic.com/v1/models?limit=100';

// Anthropic extended-thinking minimum `budget_tokens`. Uniform across every
// thinking-capable Claude model; the upper bound is request-relative
// (`budget_tokens < max_tokens`) and has no catalog-side constant, so we
// leave `max` unset and let the dashboard warning surface only the floor.
// https://docs.claude.com/en/docs/build-with-claude/extended-thinking#technical-considerations-for-thinking-budgets
// https://github.com/anthropics/anthropic-sdk-python/blob/main/src/anthropic/types/thinking_config_enabled_param.py
const ANTHROPIC_THINKING_BUDGET_MIN = 1024;

// `/v1/models` returns more fields than we consume; the parser keeps the
// ones the catalog needs and ignores the rest so a benign upstream
// addition does not fail the refresh. Unknown shapes still throw because
// dropping a required field is the kind of contract change we want to
// notice loudly.
export interface ClaudeCodeApiModel {
  id: string;
  display_name: string;
  max_input_tokens: number;
  capabilities?: {
    image_input?: { supported: boolean };
    thinking?: {
      types?: {
        enabled?: { supported: boolean };
        adaptive?: { supported: boolean };
        // https://github.com/anthropics/anthropic-sdk-typescript/blob/bd0947d98665dabee7932e46e961d84e5fd3ece0/src/resources/models.ts#L345-L377
        disabled?: { supported: boolean };
      };
    };
    // `supported` is the top-level boolean; other keys are named level
    // sub-objects `{ supported: boolean }`. The union type captures both.
    effort?: {
      supported: boolean;
      [level: string]: { supported: boolean } | boolean;
    };
  };
}

export const fetchClaudeCodeModelsList = async (
  accessToken: string,
  fetcher: Fetcher,
): Promise<ClaudeCodeApiModel[]> => {
  const headers: Record<string, string> = {
    ...CLAUDE_CODE_HEADERS_SONNET_OPUS,
    'anthropic-beta': [CLAUDE_CODE_HEADERS_SONNET_OPUS['anthropic-beta'], 'oauth-2025-04-20'].filter(Boolean).join(','),
    authorization: `Bearer ${accessToken}`,
  };
  const response = await fetcher(ANTHROPIC_MODELS_ENDPOINT, { method: 'GET', headers });
  if (!response.ok) {
    throw new UpstreamModelsUnavailableError({ status: response.status, headers: new Headers(response.headers), body: await response.text() });
  }
  const parsed = await response.json() as { data?: unknown };
  if (!Array.isArray(parsed.data)) throw new Error('Claude Code /v1/models response missing data array');
  return parsed.data.map(assertApiModel);
};

const assertApiModel = (value: unknown): ClaudeCodeApiModel => {
  if (typeof value !== 'object' || value === null) throw new TypeError('Claude Code /v1/models entry is not an object');
  const { id, display_name, max_input_tokens, capabilities: rawCapabilities } = value as Record<string, unknown>;
  if (typeof id !== 'string') throw new TypeError('Claude Code /v1/models entry missing id');
  if (typeof display_name !== 'string') throw new TypeError(`Claude Code /v1/models entry ${id} missing display_name`);
  if (typeof max_input_tokens !== 'number') throw new TypeError(`Claude Code /v1/models entry ${id} missing max_input_tokens`);
  const capabilities = parseCapabilities(rawCapabilities);
  return {
    id,
    display_name,
    max_input_tokens,
    ...(capabilities !== undefined ? { capabilities } : {}),
  };
};

// Parses the `capabilities` block from the Anthropic /v1/models response.
// Unknown sub-fields are silently skipped — Anthropic adds capabilities
// forward-compatibly, and we'd rather miss a future field than fail the catalog refresh.
const parseCapabilities = (raw: unknown): ClaudeCodeApiModel['capabilities'] => {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const cap = raw as Record<string, unknown>;
  const out: NonNullable<ClaudeCodeApiModel['capabilities']> = {};

  if (typeof cap.image_input === 'object' && cap.image_input !== null) {
    const ii = cap.image_input as Record<string, unknown>;
    if (typeof ii.supported === 'boolean') out.image_input = { supported: ii.supported };
  }

  if (typeof cap.thinking === 'object' && cap.thinking !== null) {
    const th = cap.thinking as Record<string, unknown>;
    const thinking: NonNullable<ClaudeCodeApiModel['capabilities']>['thinking'] = {};
    if (typeof th.types === 'object' && th.types !== null) {
      const types = th.types as Record<string, unknown>;
      const parsedTypes: NonNullable<typeof thinking.types> = {};
      if (typeof types.enabled === 'object' && types.enabled !== null) {
        const en = types.enabled as Record<string, unknown>;
        if (typeof en.supported === 'boolean') parsedTypes.enabled = { supported: en.supported };
      }
      if (typeof types.adaptive === 'object' && types.adaptive !== null) {
        const ad = types.adaptive as Record<string, unknown>;
        if (typeof ad.supported === 'boolean') parsedTypes.adaptive = { supported: ad.supported };
      }
      if (typeof types.disabled === 'object' && types.disabled !== null) {
        const dis = types.disabled as Record<string, unknown>;
        if (typeof dis.supported === 'boolean') parsedTypes.disabled = { supported: dis.supported };
      }
      if (parsedTypes.enabled !== undefined || parsedTypes.adaptive !== undefined || parsedTypes.disabled !== undefined) thinking.types = parsedTypes;
    }
    if (thinking.types !== undefined) out.thinking = thinking;
  }

  // `effort.supported` is required to interpret the block; skip otherwise.
  if (typeof cap.effort === 'object' && cap.effort !== null) {
    const eff = cap.effort as Record<string, unknown>;
    if (typeof eff.supported === 'boolean') {
      const effort: NonNullable<ClaudeCodeApiModel['capabilities']>['effort'] = { supported: eff.supported };
      for (const [level, levelVal] of Object.entries(eff)) {
        if (level === 'supported') continue;
        if (typeof levelVal === 'object' && levelVal !== null) {
          const lv = levelVal as Record<string, unknown>;
          if (typeof lv.supported === 'boolean') effort[level] = { supported: lv.supported };
        }
      }
      out.effort = effort;
    }
  }

  return Object.keys(out).length > 0 ? out : undefined;
};

// Pre-4.6 models return as `claude-<family>-<digits>-<digits>-YYYYMMDD`;
// the public alias is the de-dated form. Newer ids (`claude-opus-4-7`,
// `claude-fable-5-1`) have no date suffix and pass through unchanged. The
// pattern is intentionally generic over the family slug — anchoring to
// `claude-(haiku|opus|sonnet)` would silently drop a future family the
// upstream exposes before we hard-code its name.
export const aliasFromApiId = (apiId: string): string => apiId.replace(/-\d{8}$/, '');

// Derives the `generation` metadata from a model's capabilities block.
// Returns undefined when no relevant capability is present so the
// caller can omit the key entirely and keep the UpstreamModel lean.
export const generationFromCapabilities = (
  capabilities: ClaudeCodeApiModel['capabilities'],
): GenerationModelInfo | undefined => {
  if (capabilities === undefined) return undefined;

  const generation: GenerationModelInfo = {};

  if (capabilities.image_input?.supported === true) {
    generation.modalities = { input: ['text', 'image'], output: ['text'] };
  }

  const reasoning: NonNullable<GenerationModelInfo['reasoning']> = {};

  const eff = capabilities.effort;
  if (eff?.supported === true) {
    const supportedLevels = Object.entries(eff)
      .filter(([key, val]) => key !== 'supported' && typeof val === 'object' && val !== null && (val as { supported: boolean }).supported === true)
      .map(([key]) => key);
    if (supportedLevels.length > 0) {
      const defaultLevel = supportedLevels.includes('medium') ? 'medium' : supportedLevels[0]!;
      reasoning.effort = { supported: supportedLevels, default: defaultLevel };
    }
  }

  if (capabilities.thinking?.types?.enabled?.supported === true) {
    reasoning.budget_tokens = { min: ANTHROPIC_THINKING_BUDGET_MIN };
  }

  if (capabilities.thinking?.types?.adaptive?.supported === true) {
    reasoning.adaptive = true;
  }

  if (reasoning.effort !== undefined || reasoning.budget_tokens !== undefined || reasoning.adaptive !== undefined) {
    if (capabilities.thinking?.types?.disabled?.supported === true) {
      reasoning.can_disable = true;
    }
    generation.reasoning = reasoning;
  }

  return (generation.modalities !== undefined || generation.reasoning !== undefined) ? generation : undefined;
};

export const buildClaudeCodeCatalog = (
  apiModels: readonly ClaudeCodeApiModel[],
  options: UpstreamOptionValues,
): UpstreamModel[] => apiModels.map(api => {
  const alias = aliasFromApiId(api.id);
  const pricing = pricingForClaudeCodePublicModelId(alias);
  const upstreamData: ClaudeCodeUpstreamData = { upstreamModelId: api.id };
  const generation = generationFromCapabilities(api.capabilities);
  return {
    id: alias,
    upstreamModelId: api.id,
    display_name: api.display_name,
    owned_by: 'anthropic',
    kind: 'generation',
    endpoints: { anthropicMessages: {} },
    options,
    opaqueBlobCompatibilityScope: { bindToUpstream: true },
    limits: { max_context_window_tokens: api.max_input_tokens },
    upstreamData,
    ...(pricing ? { pricing } : {}),
    ...(generation ? { generation } : {}),
  };
});

export const getClaudeCodeModels = async (
  record: UpstreamRecord,
  options: UpstreamGetModelsOptions,
): Promise<readonly UpstreamModel[]> => {
  assertClaudeCodeUpstreamRecord(record);
  assertClaudeCodeUpstreamState(record.state);
  const resolvedOptions = resolveEffectiveOptions(CLAUDE_CODE_DEFAULT_OPTIONS, [record.optionOverrides]);

  // Catalog refresh mints an access token and hits /v1/models on every
  // dispatcher poll. `ensureClaudeCodeAccessToken` flips the row to
  // `refresh_failed` and throws `ClaudeCodeOAuthSessionTerminatedError`
  // when the refresh_token has died; the throw propagates so the catalog
  // cache records the failure and surfaces it on the dashboard.
  const access = await ensureClaudeCodeAccessToken({
    upstreamId: record.id,
    repo: options.repo.upstreams,
    fetcher: options.fetcher,
  });
  const apiModels = await fetchClaudeCodeModelsList(access.entry.token, options.fetcher);
  return buildClaudeCodeCatalog(apiModels, resolvedOptions);
};
