import {
  hasChatEndpoint,
  modelSupportsTextOutput,
  UPSTREAM_OPTION_IDS,
  UPSTREAM_OPTION_SPECS,
  type ModelEndpointKey,
  type ModelMetadata,
  type UpstreamOptionId,
  type UpstreamOptionOverrides,
} from '@floway-dev/upstream-shared';

export type ModelOptionProfile = Readonly<Pick<ModelMetadata, 'kind' | 'endpoints' | 'generation'>>;

const CHAT_ENDPOINTS = [
  'openaiChatCompletions',
  'openaiResponses',
  'anthropicMessages',
  'geminiGenerateContent',
] as const satisfies readonly ModelEndpointKey[];

type ChatEndpointKey = (typeof CHAT_ENDPOINTS)[number];

const TARGET_PROTOCOL_OPTION_IDS = [
  'openaiChatCompletionsTargetProtocol',
  'openaiResponsesTargetProtocol',
  'anthropicMessagesTargetProtocol',
  'geminiGenerateContentTargetProtocol',
] as const satisfies readonly UpstreamOptionId[];

type TargetProtocolOptionId = (typeof TARGET_PROTOCOL_OPTION_IDS)[number];

const TARGET_PROTOCOL_OPTION_ID_SET: ReadonlySet<string> = new Set(TARGET_PROTOCOL_OPTION_IDS);

export const isTargetProtocolOptionId = (id: UpstreamOptionId): id is TargetProtocolOptionId =>
  TARGET_PROTOCOL_OPTION_ID_SET.has(id);

// Mirrors data-plane candidate filters: these endpoints reject models
// without text output, whereas `geminiGenerateContent` also serves image-only
// generation models natively.
const TEXT_ONLY_ENDPOINTS: ReadonlySet<ModelEndpointKey> = new Set([
  'openaiCompletions',
  'openaiChatCompletions',
  'openaiResponses',
  'anthropicMessages',
]);

interface ProfileVisibilityContext {
  readonly supportsText: boolean;
  readonly hasActiveChat: boolean;
  readonly isNative: (endpoint: ModelEndpointKey) => boolean;
  readonly translationTargetBySource: ReadonlyMap<ChatEndpointKey, ChatEndpointKey>;
  readonly activeTranslationTargets: ReadonlySet<ChatEndpointKey>;
}

type NonRouteOptionId = Exclude<UpstreamOptionId, TargetProtocolOptionId>;
type VisibilityPredicate = (ctx: ProfileVisibilityContext) => boolean;

const anyTextEndpoint = (...endpoints: ModelEndpointKey[]): VisibilityPredicate =>
  ctx => ctx.supportsText && endpoints.some(ctx.isNative);
const anyChat: VisibilityPredicate = ctx => ctx.hasActiveChat;

// Protocol-grouped options default to their native endpoint, and general or
// messages-and-tools options default to active chat; only cross-cutting or
// translation-activated options state a custom predicate here.
const SPECIAL_VISIBILITY: Readonly<Partial<Record<NonRouteOptionId, VisibilityPredicate>>> = {
  usageCachedTokensAccounting: anyTextEndpoint('openaiCompletions', 'openaiChatCompletions', 'openaiResponses'),
  usageReasoningTokensAccounting: anyTextEndpoint('openaiChatCompletions', 'openaiResponses'),
  stripPromptCacheKey: anyTextEndpoint('openaiChatCompletions', 'openaiResponses'),
  inlineSystem: anyTextEndpoint('openaiChatCompletions', 'openaiResponses', 'anthropicMessages'),
  budgetToEffortThresholds: ctx =>
    ctx.supportsText && (['anthropicMessages', 'geminiGenerateContent'] as const).some(source => {
      const target = ctx.translationTargetBySource.get(source);
      return target === 'openaiChatCompletions' || target === 'openaiResponses';
    }),
  openaiResponsesPersistentEffort: anyChat,
  anthropicMessagesStripBillingAttribution: anyChat,
  anthropicMessagesFallbackMaxTokens: ctx => ctx.activeTranslationTargets.has('anthropicMessages'),
  geminiGenerateContentMissingThoughtSignature: ctx => ctx.supportsText && ctx.isNative('geminiGenerateContent'),
};

const isNonRouteOptionVisible = (id: NonRouteOptionId, ctx: ProfileVisibilityContext): boolean => {
  const special = SPECIAL_VISIBILITY[id];
  if (special !== undefined) return special(ctx);
  const { group } = UPSTREAM_OPTION_SPECS[id];
  return group === 'general' || group === 'messagesAndTools' ? ctx.hasActiveChat : ctx.isNative(group);
};

interface TargetProtocolRouteInfo {
  readonly selectableTargets: readonly ChatEndpointKey[];
  readonly inheritedTarget: ChatEndpointKey | null;
  readonly inheritedSource: 'default' | 'upstream';
}

interface UpstreamOptionVisibility {
  readonly visibleOptionIds: ReadonlySet<UpstreamOptionId>;
  readonly targetRoutes: Readonly<Partial<Record<TargetProtocolOptionId, TargetProtocolRouteInfo>>>;
  readonly showChatCompletionsPresets: boolean;
}

const NON_ROUTE_OPTION_IDS = UPSTREAM_OPTION_IDS.filter(
  (id): id is NonRouteOptionId => !isTargetProtocolOptionId(id),
);

export const computeOptionVisibility = (
  profiles: readonly ModelOptionProfile[],
  scope: 'upstream' | 'model',
  parentOverrides?: UpstreamOptionOverrides,
  localOverrides?: UpstreamOptionOverrides,
): UpstreamOptionVisibility => {
  const visibleOptionIds = new Set<UpstreamOptionId>(['onClientDisconnect']);
  let showChatCompletionsPresets = false;

  const routeAccumulators = new Map<
    TargetProtocolOptionId,
    {
      readonly selectable: Set<ChatEndpointKey>;
      readonly inherited: Set<ChatEndpointKey>;
      readonly sources: Set<'default' | 'upstream'>;
    }
  >();

  for (const profile of profiles) {
    const supportsText = modelSupportsTextOutput(profile);
    const isNative = (endpoint: ModelEndpointKey): boolean =>
      profile.endpoints[endpoint] !== undefined && (!TEXT_ONLY_ENDPOINTS.has(endpoint) || supportsText);
    const hasActiveChat = supportsText && hasChatEndpoint(profile.endpoints);
    const translationTargetBySource = new Map<ChatEndpointKey, ChatEndpointKey>();
    const activeTranslationTargets = new Set<ChatEndpointKey>();
    if (hasActiveChat) {
      for (const optionId of TARGET_PROTOCOL_OPTION_IDS) {
        const spec = UPSTREAM_OPTION_SPECS[optionId];
        if (isNative(spec.group)) continue;
        const [, ...fallbackTargets] = spec.values;
        const availableTargets = fallbackTargets.filter(isNative);
        const defaultTarget = availableTargets[0];
        if (defaultTarget === undefined) {
          throw new Error(`Active chat profile has no fallback target for "${optionId}".`);
        }

        const effectiveOverride = localOverrides?.[optionId] ?? parentOverrides?.[optionId];
        const effectiveTarget = effectiveOverride !== undefined
          && effectiveOverride !== 'auto'
          && availableTargets.includes(effectiveOverride)
          ? effectiveOverride
          : defaultTarget;
        translationTargetBySource.set(spec.group, effectiveTarget);
        activeTranslationTargets.add(effectiveTarget);

        if (availableTargets.length < 2) continue;

        const rawUpstream = parentOverrides?.[optionId];
        const validUpstream = rawUpstream !== undefined && rawUpstream !== 'auto' && availableTargets.includes(rawUpstream)
          ? rawUpstream
          : undefined;

        let acc = routeAccumulators.get(optionId);
        if (!acc) {
          acc = { selectable: new Set(), inherited: new Set(), sources: new Set() };
          routeAccumulators.set(optionId, acc);
        }
        for (const candidate of availableTargets) acc.selectable.add(candidate);
        acc.inherited.add(validUpstream ?? defaultTarget);
        acc.sources.add(validUpstream !== undefined ? 'upstream' : 'default');
      }
    }

    if (isNative('openaiChatCompletions')) showChatCompletionsPresets = true;

    const ctx: ProfileVisibilityContext = {
      supportsText,
      hasActiveChat,
      isNative,
      translationTargetBySource,
      activeTranslationTargets,
    };
    for (const id of NON_ROUTE_OPTION_IDS) {
      if (!visibleOptionIds.has(id) && isNonRouteOptionVisible(id, ctx)) visibleOptionIds.add(id);
    }
  }

  const targetRoutes: Partial<Record<TargetProtocolOptionId, TargetProtocolRouteInfo>> = {};
  for (const optionId of TARGET_PROTOCOL_OPTION_IDS) {
    const acc = routeAccumulators.get(optionId);
    if (!acc) continue;
    visibleOptionIds.add(optionId);
    // Upstream-level settings apply across a dynamic catalog of models, so
    // their built-in default stays `auto`; only single-model scope resolves
    // `auto` to the concrete protocol selected for that model's endpoints.
    const inheritedTarget = scope === 'model' && acc.inherited.size === 1
      ? acc.inherited.values().next().value!
      : null;
    targetRoutes[optionId] = {
      selectableTargets: CHAT_ENDPOINTS.filter(ep => acc.selectable.has(ep)),
      inheritedTarget,
      inheritedSource: inheritedTarget !== null && acc.sources.size === 1 && acc.sources.has('upstream')
        ? 'upstream'
        : 'default',
    };
  }

  return { visibleOptionIds, targetRoutes, showChatCompletionsPresets };
};
