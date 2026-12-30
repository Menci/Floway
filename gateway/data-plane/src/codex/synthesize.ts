// Matched client-catalog entries retain their model-specific instructions and
// opaque fields. Floway's catalog model metadata controls identity, priced
// service tiers, modalities, reasoning presets, and context limits.

import type { ChatTargetApi } from '../pipelines/chat/common/index.ts';
import { openaiResponsesTargetPicker } from '../pipelines/chat/openai-responses/lib/shape.ts';
import {
  bundledPersistentProfile,
  meetsCodexMinimum,
  supportsBundledPersistent,
  type CatalogModel,
  type CodexCatalogCapabilities,
  type CodexPersistentProfile,
  type CodexServiceTier,
} from './catalog.ts';
import { synthesizedBaseInstructions } from './synthesized-base-instructions.ts';
import type { InternalModel } from '@floway-dev/gateway-catalog';
import type { UpstreamModel, UpstreamOptionValues } from '@floway-dev/upstream';

// Keep the established 128K compaction policy for synthesized models whose
// provider has no published limit. Operators can replace it with a model limit.
const CONSERVATIVE_DEFAULT_CONTEXT_WINDOW = 128_000;

// Client-side tools referenced by Codex's Persistent instructions.
// https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/core/src/tools/spec_plan.rs#L1610-L1745
const PERSISTENT_EXPERIMENTAL_TOOLS = ['clock', 'send_message_to_user_async', 'request_user_input_async'] as const;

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
  // Codex selects local agent tools from the advertised version.
  // https://github.com/openai/codex/blob/29eb79e9866b3262a777fdf8195c1b9e63684c91/codex-rs/core/src/session/mod.rs#L5046-L5057
  multi_agent_version: 'v2',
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

interface CodexModelSource {
  endpoints: UpstreamModel['endpoints'];
  generation?: UpstreamModel['generation'];
  // An explicit false still means the provider declared its choices. Never
  // borrow efforts from a snapshot if all of those choices were local.
  supportsDisabledReasoning?: boolean | undefined;
  persistentEffort?: UpstreamOptionValues['openaiResponsesPersistentEffort'] | undefined;
  openaiResponsesTargetProtocol?: UpstreamOptionValues['openaiResponsesTargetProtocol'] | undefined;
}

// OpenAI Responses routes that accept Codex `input_audio` either natively or
// through cross-protocol request translation (Anthropic Messages has no audio
// input surface and rejects it).
const CODEX_AUDIO_TARGET_APIS = new Set<ChatTargetApi>([
  'openaiResponses',
  'openaiChatCompletions',
  'geminiGenerateContent',
]);

const supportsCodexAudioRoute = (
  endpoints: UpstreamModel['endpoints'],
  targetProtocol: UpstreamOptionValues['openaiResponsesTargetProtocol'] = 'auto',
): boolean =>
  openaiResponsesTargetPicker.canServe(endpoints)
  && CODEX_AUDIO_TARGET_APIS.has(openaiResponsesTargetPicker.pick({
    endpoints,
    options: { openaiResponsesTargetProtocol: targetProtocol } as UpstreamOptionValues,
  }));

const isNativePersistentSource = (upstream: CodexModelSource): boolean =>
  upstream.endpoints.openaiResponses !== undefined && (
    upstream.supportsDisabledReasoning === true
    || upstream.generation?.reasoning?.effort?.supported.includes('disabled') === true
    || upstream.generation?.reasoning?.effort?.supported.includes('persistent') === true
  );

const isShimmedPersistentSource = (upstream: CodexModelSource): boolean =>
  !isNativePersistentSource(upstream)
  && upstream.persistentEffort !== undefined
  && ('value' in upstream.persistentEffort
    ? upstream.persistentEffort.value.trim() !== ''
    : upstream.persistentEffort.preset !== 'off');

// Only effort presets fit Codex's catalog. Floway translates them into
// upstream-specific budgets or adaptive thinking at request time.
// https://github.com/openai/codex/blob/f66d793a2d78287c8c28a5f41f39c58ac49bcc25/codex-rs/protocol/src/openai_models.rs#L356-L357
const applyReasoning = (
  entry: CatalogModel,
  model: InternalModel,
  upstreams: readonly CodexModelSource[],
  { clientVersion, ultraReasoningLevel, persistentProfile }: CodexCatalogCapabilities,
  compatible: boolean,
): CodexPersistentProfile | undefined => {
  const reasoning = model.generation?.reasoning;
  const registry = reasoning?.effort;
  // Alias metadata already accounts for fixed efforts and target intersections.
  // A slug match cannot restore a choice that the alias or upstream omitted.
  const inheritLevels = model.aliasedFrom === undefined && !upstreams.some(upstream => upstream.supportsDisabledReasoning !== undefined);
  const levels = registry !== undefined
    ? [
        ...(reasoning?.can_disable === true ? [{ effort: 'none', description: '' }] : []),
        ...registry.supported.map(effort => ({ effort, description: '' })),
      ]
    : inheritLevels ? entry.supported_reasoning_levels ?? [] : [];
  // https://github.com/openai/codex/blob/rust-v0.177.0/codex-rs/protocol/src/openai_models/reasoning_effort.rs#L9-L39
  const wire = levels.filter(({ effort }) => effort !== 'ultra' && effort !== 'persistent');
  // The public list can come from the first provider. Codex resolves Ultra
  // before routing, so its wire effort must also work on declared fallbacks.
  const thinking = wire.filter(({ effort }) => effort !== 'none' && effort !== 'disabled'
    && upstreams.every(upstream => upstream.generation?.reasoning?.effort?.supported.includes(effort)
      ?? upstream.supportsDisabledReasoning === undefined));

  // Older v2 clients always send Max for Ultra, even with an explicit mapping.
  // From 0.151.0 Codex honors model-specific mappings and resolves Persistent.
  // https://github.com/openai/codex/blob/rust-v0.150.0/codex-rs/core/src/client.rs#L179-L184
  // https://github.com/openai/codex/blob/rust-v0.151.0/codex-rs/core/src/client.rs#L182-L215
  const legacy = clientVersion !== undefined && !meetsCodexMinimum(clientVersion, '0.151.0');
  const ultraFallback = legacy ? thinking.find(level => level.effort === 'max')?.effort : thinking.at(-1)?.effort;
  // A standalone catalog entry carries its own preset. For a versioned
  // request only the exact client snapshot can establish Ultra support.
  const ultraPreset = ultraReasoningLevel ?? (clientVersion === undefined ? levels.find(level => level.effort === 'ultra') : undefined);
  const ultra = ultraFallback === undefined ? undefined : ultraPreset;

  const aliasPinsEffort = model.aliasedFrom?.targets.some(target => target.rules.reasoning?.effort !== undefined) === true;

  // Persistent natively needs a Responses route accepting "disabled" on every
  // reachable target; non-native routes opt in via `openaiResponsesPersistentEffort`.
  // https://github.com/openai/codex/blob/rust-v0.177.0/codex-rs/protocol/src/openai_models/reasoning_effort.rs#L9-L39
  const nativePersistent = clientVersion !== undefined && !legacy && compatible && model.endpoints.openaiResponses !== undefined
    && !aliasPinsEffort
    && upstreams.length > 0 && upstreams.every(isNativePersistentSource);
  const effectivePersistentProfile = persistentProfile
    ?? (clientVersion !== undefined && supportsBundledPersistent(clientVersion) ? bundledPersistentProfile : undefined);
  const shimmedPersistent = !nativePersistent
    && clientVersion !== undefined
    && effectivePersistentProfile !== undefined
    && !aliasPinsEffort
    && upstreams.length > 0
    && upstreams.some(isShimmedPersistentSource)
    && upstreams.every(upstream => isNativePersistentSource(upstream) || isShimmedPersistentSource(upstream));
  const persistent = nativePersistent || shimmedPersistent;

  const supported = levels.filter(level => {
    if (level.effort === 'ultra') return ultra !== undefined;
    if (level.effort === 'persistent') return persistent;
    return true;
  });
  if (ultra && !supported.some(level => level.effort === 'ultra')) supported.push(ultra);
  if (persistent && !supported.some(level => level.effort === 'persistent')) {
    const preset = entry.supported_reasoning_levels?.find(level => level.effort === 'persistent')
      ?? effectivePersistentProfile?.reasoningLevel;
    supported.push(preset ?? { effort: 'persistent', description: '' });
  }
  entry.supported_reasoning_levels = supported;

  if (ultra !== undefined && ultraFallback !== undefined) {
    if (entry.multi_agent_version === undefined) entry.multi_agent_version = 'v2';
    // Explicit null asks Codex to try Max, then the last non-Ultra preset.
    // Keep that fallback only when it would yield an enabled wire effort.
    const mapped = entry.multi_agent_reasoning_effort === null
      ? (wire.find(level => level.effort === 'max') ?? supported.findLast(level => level.effort !== 'ultra'))?.effort
      : entry.multi_agent_reasoning_effort;
    if (legacy || !thinking.some(level => level.effort === mapped)) entry.multi_agent_reasoning_effort = ultraFallback;
  }

  if (registry !== undefined) entry.default_reasoning_level = registry.default;
  const preferred = entry.default_reasoning_level;
  if (typeof preferred === 'string' && !(supported.length === 0 && preferred === 'none')
    && !supported.some(level => level.effort === preferred)) {
    entry.default_reasoning_level = wire[0]?.effort ?? null;
  }

  return shimmedPersistent ? effectivePersistentProfile : undefined;
};

export const synthesizeCatalogEntry = (
  model: InternalModel,
  candidate?: CatalogModel,
  capabilities: CodexCatalogCapabilities = {},
  catalogServiceTiers: ReadonlyMap<string, CodexServiceTier> = EMPTY_SERVICE_TIERS,
  chatUpstreamModels: readonly CodexModelSource[] = [],
): CatalogModel & { input_modalities: string[] } => {
  const { clientVersion } = capabilities;
  const compatible = candidate?.minimal_client_version == null
    || (clientVersion !== undefined && meetsCodexMinimum(clientVersion, candidate.minimal_client_version));
  const base = compatible ? candidate : undefined;
  // Codex 0.147.0+ reads `model_messages.instructions_template` directly and
  // ignores top-level `base_instructions`; strip it from matched entries too.
  // https://github.com/openai/codex/blob/df72fdb415ee7d21b19aaf3d0e8f30101273273d/codex-rs/protocol/src/openai_models.rs#L633-L685
  const { base_instructions: _sourceBaseInstructions, ...source }: CatalogModel = base ?? BASELINE;

  // Aliases own their announced modalities and original-detail setting.
  const directModels = model.aliasedFrom === undefined ? chatUpstreamModels : undefined;
  const routeSupportsAudio = chatUpstreamModels.length > 0
    ? chatUpstreamModels.every(upstreamModel => supportsCodexAudioRoute(
        upstreamModel.endpoints,
        upstreamModel.openaiResponsesTargetProtocol,
      ))
    : supportsCodexAudioRoute(model.endpoints);
  const supportsAudio = capabilities.audioInput === true
    && routeSupportsAudio
    && model.generation?.modalities?.input.includes('audio') === true
    && (directModels?.every(upstreamModel => upstreamModel.generation?.modalities?.input.includes('audio') === true) ?? true);
  const inputModalities = (model.generation?.modalities?.input ?? source.input_modalities ?? BASELINE.input_modalities)
    .filter(m => m !== 'audio' || supportsAudio);
  const hasImage = inputModalities.includes('image');
  const imageDetailOriginal = directModels?.length
    ? directModels.every(upstreamModel => upstreamModel.generation?.image_detail_original === true)
    : model.generation?.image_detail_original === true;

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
    service_tiers: serviceTiers,
    additional_speed_tiers: serviceTiers.some(tier => tier.id === 'priority') ? ['fast'] : [],
    context_window: contextWindow,
    max_context_window: contextWindow,
  };

  const shimmedPersistentProfile = applyReasoning(entry, model, chatUpstreamModels, capabilities, compatible);

  if (base === undefined) {
    entry.model_messages = { instructions_template: synthesizedBaseInstructions(model.id, model.display_name ?? model.id) };
  }

  if (shimmedPersistentProfile !== undefined) {
    const baseHasNativePersistent = base?.supported_reasoning_levels?.some(level => level.effort === 'persistent') === true;
    if (!baseHasNativePersistent) {
      const currentMessages = entry.model_messages ?? {};
      entry.model_messages = {
        ...currentMessages,
        ...(shimmedPersistentProfile.instructions === undefined
          ? {}
          : { persistent_instructions: shimmedPersistentProfile.instructions }),
        ...(shimmedPersistentProfile.turnBudget === undefined
          ? {}
          : { persistent_turn_budget: structuredClone(shimmedPersistentProfile.turnBudget) }),
      };
      const existingTools = Array.isArray(entry.experimental_supported_tools)
        ? entry.experimental_supported_tools.filter((tool): tool is string => typeof tool === 'string')
        : [];
      const mergedTools = [...existingTools];
      for (const tool of PERSISTENT_EXPERIMENTAL_TOOLS) {
        if (!mergedTools.includes(tool)) mergedTools.push(tool);
      }
      entry.experimental_supported_tools = mergedTools;
    }
  }

  return entry;
};
