// Matched client-catalog entries retain their model-specific instructions and
// opaque fields. Floway's catalog model metadata controls identity, priced
// service tiers, modalities, reasoning presets, and context limits.

import type { CatalogModel, CodexCatalogCapabilities, CodexReasoningLevel, CodexServiceTier } from './catalog.ts';
import { synthesizedBaseInstructions } from './synthesized-base-instructions.ts';
import type { InternalModel } from '@floway-dev/gateway-catalog';
import type { UpstreamModel } from '@floway-dev/upstream';

// Keep the established 128K compaction policy for synthesized models whose
// provider has no published limit. Operators can replace it with a model limit.
const CONSERVATIVE_DEFAULT_CONTEXT_WINDOW = 128_000;

// Current model metadata and legacy wire fields for older Codex clients.
// https://github.com/openai/codex/blob/15fd656ddb55bd82a208fb9f00681880523f5260/codex-rs/protocol/src/openai_models.rs#L404-L511
// https://github.com/openai/codex/blob/15fd656ddb55bd82a208fb9f00681880523f5260/codex-rs/protocol/src/openai_models.rs#L838-L943
// https://github.com/openai/codex/blob/7ca611348db9446711ed16ed81c84095e3721cee/codex-rs/protocol/src/openai_models.rs#L283-L337
const BASELINE = {
  slug: '',
  description: '',
  truncation_policy: { mode: 'tokens', limit: 10000 },
  input_modalities: ['text'],
  supports_image_detail_original: false,
  web_search_tool_type: 'text',
  supports_parallel_tool_calls: true,
  supported_reasoning_levels: [],
  shell_type: 'shell_command',
  // Synthesized models match modern Codex flagships in `code_mode_only` so
  // `synthesizedBaseInstructions`'s `functions.exec` / `ALL_TOOLS` guidance
  // aligns with the exposed tools, and `apply_patch_tool_type: 'freeform'`
  // registers `tools.apply_patch` inside `exec` while hiding the top-level tool.
  // Keep `supports_search_tool: false`: enabling it makes Codex emit
  // `tool_search` and `defer_loading: true` tools that non-OpenAI models do
  // not support and Floway's Responses translator explicitly rejects.
  // https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/protocol/src/openai_models.rs#L509-L514
  // https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/core/src/tools/spec_plan.rs#L268-L276
  // https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/core/src/tools/spec_plan.rs#L397-L403
  // https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/core/src/tools/spec_plan.rs#L863-L873
  // https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/core/src/tools/spec_plan.rs#L1407-L1410
  tool_mode: 'code_mode_only',
  supports_search_tool: false,
  // `synthesizedBaseInstructions` already embeds `# Using skills` and
  // `# Plugins and Apps` from the flagship template; disable the client-side
  // usage injections (notably `include_apps_usage_instructions`, which defaults
  // to true in Codex) so they are not duplicated.
  // https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/protocol/src/openai_models.rs#L450-L455
  include_skills_usage_instructions: false,
  include_plugin_usage_instructions: false,
  include_apps_usage_instructions: false,
  support_verbosity: false,
  default_verbosity: null,
  supported_in_api: true,
  // Current clients default summary-parameter support to true; the legacy
  // supports_reasoning_summaries field alone no longer suppresses the parameter.
  // https://github.com/openai/codex/blob/15fd656ddb55bd82a208fb9f00681880523f5260/codex-rs/core/src/client.rs#L873-L887
  supports_reasoning_summary_parameter: false,
  supports_reasoning_summaries: false,
  apply_patch_tool_type: 'freeform',
  default_reasoning_summary: 'none',
  model_messages: { instructions_template: '' },
  experimental_supported_tools: [],
  additional_speed_tiers: [],
  service_tiers: [],
  priority: 0,
  visibility: 'list',
  availability_nux: null,
  upgrade: null,
  // Let Codex derive the threshold from the selected window, including local
  // model_context_window overrides, rather than pinning it to the default.
  // https://github.com/openai/codex/blob/15fd656ddb55bd82a208fb9f00681880523f5260/codex-rs/protocol/src/openai_models.rs#L524-L537
  auto_compact_token_limit: null,
  context_window: CONSERVATIVE_DEFAULT_CONTEXT_WINDOW,
} satisfies CatalogModel;

// Every distinct registry serviceTier selector is a billable wire id. Codex
// derives slash-command names from tier display names (`priority` with name
// `Fast` becomes `/fast`), so prefer metadata from the matched model and then
// the rest of the client catalog. Custom ids remain usable through the final
// id-as-name fallback.
// https://github.com/openai/codex/blob/be2951ea34f0d295ed0becf97079f92fa5f6950e/codex-rs/tui/src/chatwidget/service_tiers.rs#L76-L104
const EMPTY_SERVICE_TIERS: ReadonlyMap<string, CodexServiceTier> = new Map();

const deriveServiceTiers = (
  model: InternalModel,
  modelTiers: readonly CodexServiceTier[],
  catalogTierById: ReadonlyMap<string, CodexServiceTier>,
): CodexServiceTier[] => {
  const entries = model.pricing?.entries;
  if (entries === undefined || entries.length === 0) return [];
  const ids = new Set<string>();
  for (const entry of entries) {
    const tier = entry.selector?.serviceTier;
    if (typeof tier === 'string') ids.add(tier);
  }
  if (ids.size === 0) return [];
  const modelTierById = new Map<string, CodexServiceTier>();
  for (const tier of modelTiers) modelTierById.set(tier.id, tier);
  return [...ids].map(id => modelTierById.get(id) ?? catalogTierById.get(id) ?? { id, name: id, description: '' });
};

export const synthesizeCatalogEntry = (
  model: InternalModel,
  base?: CatalogModel,
  capabilities: CodexCatalogCapabilities = {},
  catalogServiceTiers: ReadonlyMap<string, CodexServiceTier> = EMPTY_SERVICE_TIERS,
  chatUpstreamModels?: readonly UpstreamModel[],
): CatalogModel & { input_modalities: string[] } => {
  // Codex 0.147.0+ reads `model_messages.instructions_template` directly and
  // ignores top-level `base_instructions`; strip it from matched entries too.
  // https://github.com/openai/codex/blob/df72fdb415ee7d21b19aaf3d0e8f30101273273d/codex-rs/protocol/src/openai_models.rs#L633-L685
  const { base_instructions: _sourceBaseInstructions, ...source }: CatalogModel = base ?? BASELINE;

  const supportsAudio = capabilities.audioInput && model.endpoints.openaiResponses !== undefined && model.chat?.modalities?.input.includes('audio')
    && (chatUpstreamModels?.every(upstreamModel => upstreamModel.endpoints.openaiResponses !== undefined && upstreamModel.chat?.modalities?.input.includes('audio')) ?? true);
  const inputModalities = (model.chat?.modalities?.input ?? source.input_modalities ?? BASELINE.input_modalities)
    .filter(m => m !== 'audio' || supportsAudio);
  const hasImage = inputModalities.includes('image');
  const imageDetailOriginal = chatUpstreamModels?.length
    ? chatUpstreamModels.every(upstreamModel => upstreamModel.chat?.image_detail_original === true)
    : model.chat?.image_detail_original === true;

  // Lossy projection: Codex CLI's catalog wire can only model effort-tiered
  // reasoning (`supported_reasoning_levels: [{effort, description}]` +
  // `default_reasoning_level`), mirroring the ModelInfo fields
  // `supported_reasoning_levels: Vec<ReasoningEffortPreset>` and
  // `default_reasoning_level: Option<ReasoningEffort>`
  // (https://github.com/openai/codex/blob/f66d793a2d78287c8c28a5f41f39c58ac49bcc25/codex-rs/protocol/src/openai_models.rs#L356-L357).
  // Floway's `chat.reasoning` is richer: `budget_tokens`, `adaptive`, and
  // `mandatory` don't fit the Codex wire and are silently dropped here. The
  // omission is benign at request-time: Codex CLI sends `reasoning.effort`
  // from the global default, and Floway's translation layer maps that
  // effort value into the appropriate upstream representation (e.g.
  // Anthropic `thinking.budget_tokens`).
  const registryEffort = model.chat?.reasoning?.effort;
  const supportedReasoning: CodexReasoningLevel[] = registryEffort !== undefined
    ? registryEffort.supported.map(effort => ({ effort, description: '' }))
    : (source.supported_reasoning_levels ?? BASELINE.supported_reasoning_levels);
  // Codex resolves local presets before dispatch. Only wire efforts can back Ultra.
  // https://github.com/openai/codex/blob/rust-v0.177.0/codex-rs/protocol/src/openai_models/reasoning_effort.rs#L9-L39
  const isLocal = (effort: string): boolean => effort === 'ultra' || effort === 'persistent';
  const highestThinkingEffort = supportedReasoning.findLast(level => level.effort !== 'none' && !isLocal(level.effort))?.effort;
  if (registryEffort !== undefined) {
    const localLevels = chatUpstreamModels?.length
      ? chatUpstreamModels[0].codexReasoningLevels ?? []
      : source.supported_reasoning_levels?.map(level => level.effort).filter(isLocal) ?? [];
    for (const effort of localLevels) {
      if (supportedReasoning.some(level => level.effort === effort)) continue;
      const preset = source.supported_reasoning_levels?.find(level => level.effort === effort);
      supportedReasoning.push((effort === 'ultra' ? capabilities.ultraReasoningLevel : undefined) ?? preset ?? { effort, description: '' });
    }
  }
  const hasUltra = supportedReasoning.some(level => level.effort === 'ultra');
  const ultraToAppend = highestThinkingEffort !== undefined && !hasUltra ? capabilities.ultraReasoningLevel : undefined;

  const upstreamLimits = [model.limits.max_context_window_tokens, model.limits.max_prompt_tokens]
    .filter((limit): limit is number => limit !== undefined);
  const contextWindow = upstreamLimits.length > 0
    ? Math.min(...upstreamLimits)
    : source.context_window ?? BASELINE.context_window;
  const serviceTiers = deriveServiceTiers(model, source.service_tiers ?? [], catalogServiceTiers);

  const entry: CatalogModel & { input_modalities: string[] } = {
    ...source,
    slug: model.id,
    display_name: model.display_name ?? source.display_name ?? model.id,
    input_modalities: [...inputModalities],
    supports_image_detail_original: imageDetailOriginal,
    web_search_tool_type: hasImage ? 'text_and_image' : 'text',
    supported_reasoning_levels: ultraToAppend === undefined ? supportedReasoning : [...supportedReasoning, ultraToAppend],
    service_tiers: serviceTiers,
    additional_speed_tiers: serviceTiers.some(tier => tier.id === 'priority') ? ['fast'] : [],
    context_window: contextWindow,
    max_context_window: contextWindow,
  };

  // Codex uses the advertised version to select the local agent tools for a new thread.
  // https://github.com/openai/codex/blob/29eb79e9866b3262a777fdf8195c1b9e63684c91/codex-rs/core/src/session/mod.rs#L5046-L5057
  if ((base === undefined || ultraToAppend !== undefined) && entry.multi_agent_version === undefined) {
    entry.multi_agent_version = 'v2';
  }

  // Codex resolves Ultra through this field before sending the wire effort.
  // Keep a valid client-catalog mapping (including explicit `null`), falling
  // back to the last enabled thinking preset.
  // https://github.com/openai/codex/blob/29eb79e9866b3262a777fdf8195c1b9e63684c91/codex-rs/protocol/src/openai_models/reasoning_effort.rs#L9-L35
  if ((hasUltra || ultraToAppend !== undefined) && highestThinkingEffort !== undefined && entry.multi_agent_reasoning_effort !== null
    && !supportedReasoning.some(level => !isLocal(level.effort) && level.effort === entry.multi_agent_reasoning_effort)) {
    entry.multi_agent_reasoning_effort = highestThinkingEffort;
  }

  // Registry defaults are validated against wire efforts during discovery.
  // A client snapshot can also carry a default absent from its own presets.
  if (registryEffort !== undefined) {
    entry.default_reasoning_level = registryEffort.default;
  } else if (typeof entry.default_reasoning_level === 'string'
    && !supportedReasoning.some(level => level.effort === entry.default_reasoning_level)) {
    entry.default_reasoning_level = supportedReasoning[0]?.effort ?? null;
  }

  if (base === undefined) {
    entry.model_messages = { instructions_template: synthesizedBaseInstructions(model.id, model.display_name ?? model.id) };
  }

  return entry;
};
