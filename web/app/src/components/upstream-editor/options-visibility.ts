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

const BUDGET_TO_EFFORT_PAIRS: readonly (readonly [source: ChatEndpointKey, target: ChatEndpointKey])[] = [
  ['anthropicMessages', 'openaiChatCompletions'],
  ['anthropicMessages', 'openaiResponses'],
  ['geminiGenerateContent', 'openaiChatCompletions'],
  ['geminiGenerateContent', 'openaiResponses'],
];

interface ProfileVisibilityContext {
  readonly supportsText: boolean;
  readonly hasActiveChat: boolean;
  readonly isNative: (endpoint: ModelEndpointKey) => boolean;
  readonly translationTargetBySource: ReadonlyMap<ChatEndpointKey, ChatEndpointKey>;
  readonly activeTranslationTargets: ReadonlySet<ChatEndpointKey>;
}

type NonRouteOptionId = Exclude<UpstreamOptionId, TargetProtocolOptionId>;
type VisibilityRule = 'always' | ((ctx: ProfileVisibilityContext) => boolean);

const anyTextEndpoint = (...endpoints: ModelEndpointKey[]): VisibilityRule =>
  ctx => ctx.supportsText && endpoints.some(ctx.isNative);
const nativeEndpoint = (endpoint: ModelEndpointKey, requiresText = false): VisibilityRule =>
  ctx => (!requiresText || ctx.supportsText) && ctx.isNative(endpoint);
const anyChat: VisibilityRule = ctx => ctx.hasActiveChat;

const NON_ROUTE_VISIBILITY: Readonly<Record<NonRouteOptionId, VisibilityRule>> = {
  usageCachedTokensAccounting: anyTextEndpoint('openaiCompletions', 'openaiChatCompletions', 'openaiResponses'),
  usageReasoningTokensAccounting: anyTextEndpoint('openaiChatCompletions', 'openaiResponses'),
  stripPromptCacheKey: anyTextEndpoint('openaiChatCompletions', 'openaiResponses'),
  forceBreakPrefixCache: anyChat,
  onClientDisconnect: 'always',

  instructionRole: anyChat,
  inlineSystem: anyTextEndpoint('openaiChatCompletions', 'openaiResponses', 'anthropicMessages'),
  mergeConsecutiveSameRole: anyChat,
  emptyToolsToolChoiceNone: anyChat,
  minMaxTokens: anyChat,
  budgetToEffortThresholds: ctx =>
    ctx.supportsText && BUDGET_TO_EFFORT_PAIRS.some(([src, dst]) => ctx.translationTargetBySource.get(src) === dst),

  openaiChatCompletionsMaxTokensParam: nativeEndpoint('openaiChatCompletions'),
  openaiChatCompletionsDisableThinkingStyle: nativeEndpoint('openaiChatCompletions'),
  openaiChatCompletionsContinuousUsageStats: nativeEndpoint('openaiChatCompletions'),
  openaiChatCompletionsJsonSchemaFallback: nativeEndpoint('openaiChatCompletions'),
  openaiChatCompletionsStrictFieldWhitelist: nativeEndpoint('openaiChatCompletions'),
  openaiChatCompletionsToolResultMedia: nativeEndpoint('openaiChatCompletions'),
  openaiChatCompletionsCustomTools: nativeEndpoint('openaiChatCompletions'),

  openaiResponsesPersistentEffort: anyChat,
  openaiResponsesStore: nativeEndpoint('openaiResponses'),
  openaiResponsesDisableThinkingStyle: nativeEndpoint('openaiResponses'),
  openaiResponsesCompaction: nativeEndpoint('openaiResponses'),
  openaiResponsesWebSearch: nativeEndpoint('openaiResponses'),
  openaiResponsesImageGeneration: nativeEndpoint('openaiResponses'),
  openaiResponsesCollaboration: nativeEndpoint('openaiResponses'),
  openaiResponsesCustomTools: nativeEndpoint('openaiResponses'),
  openaiResponsesAgentMessages: nativeEndpoint('openaiResponses'),
  openaiResponsesStandaloneToolOutput: nativeEndpoint('openaiResponses'),
  openaiResponsesNullUnresolvedFunctionCallNamespace: nativeEndpoint('openaiResponses'),

  anthropicMessagesWebSearch: nativeEndpoint('anthropicMessages'),
  anthropicMessagesSafeguards: nativeEndpoint('anthropicMessages'),
  anthropicMessagesStripBillingAttribution: anyChat,
  anthropicMessagesFallbackMaxTokens: ctx => ctx.activeTranslationTargets.has('anthropicMessages'),

  geminiGenerateContentWebSearch: nativeEndpoint('geminiGenerateContent'),
  geminiGenerateContentUrlContext: nativeEndpoint('geminiGenerateContent'),
  geminiGenerateContentMissingThoughtSignature: nativeEndpoint('geminiGenerateContent', true),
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
  const visibleOptionIds = new Set<UpstreamOptionId>();
  let showChatCompletionsPresets = false;

  const routeAccumulators = new Map<
    TargetProtocolOptionId,
    {
      readonly selectable: Set<ChatEndpointKey>;
      readonly inherited: Set<ChatEndpointKey>;
      readonly sources: Set<'default' | 'upstream'>;
    }
  >();

  for (const id of NON_ROUTE_OPTION_IDS) {
    if (NON_ROUTE_VISIBILITY[id] === 'always') visibleOptionIds.add(id);
  }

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
      if (visibleOptionIds.has(id)) continue;
      const rule = NON_ROUTE_VISIBILITY[id];
      if (rule !== 'always' && rule(ctx)) visibleOptionIds.add(id);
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
