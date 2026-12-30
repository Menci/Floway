import {
  hasChatEndpoint,
  modelSupportsTextOutput,
  UPSTREAM_OPTION_IDS,
  UPSTREAM_OPTION_SPECS,
  type GenerationModelInfo,
  type ModelEndpointKey,
  type ModelEndpoints,
  type ModelKind,
  type UpstreamOptionGroupId,
  type UpstreamOptionId,
  type UpstreamOptionOverrides,
} from '@floway-dev/upstream-shared';

export interface ModelOptionProfile {
  readonly kind: ModelKind;
  readonly endpoints: ModelEndpoints;
  readonly generation?: GenerationModelInfo;
}

export const ENDPOINT_PROTOCOL_ORDER: readonly ModelEndpointKey[] = [
  'openaiChatCompletions',
  'openaiResponses',
  'anthropicMessages',
  'geminiGenerateContent',
  'openaiCompletions',
  'openaiImagesGenerations',
  'openaiImagesEdits',
  'openaiEmbeddings',
  'openaiAudioTranscriptions',
  'openaiAudioSpeech',
  'rerank',
  'decision',
];

export type ChatEndpointKey =
  | 'openaiChatCompletions'
  | 'openaiResponses'
  | 'anthropicMessages'
  | 'geminiGenerateContent';

const CHAT_ENDPOINTS: readonly ChatEndpointKey[] = [
  'openaiChatCompletions',
  'openaiResponses',
  'anthropicMessages',
  'geminiGenerateContent',
];

export type TargetProtocolOptionId =
  | 'openaiChatCompletionsTargetProtocol'
  | 'openaiResponsesTargetProtocol'
  | 'anthropicMessagesTargetProtocol'
  | 'geminiGenerateContentTargetProtocol';

interface TargetProtocolRouteSpec {
  readonly optionId: TargetProtocolOptionId;
  readonly source: ChatEndpointKey;
  /** Native protocol first, followed by data-plane default translation preference order. */
  readonly defaultOrder: readonly [ChatEndpointKey, ...ChatEndpointKey[]];
}

// Mirrors the target pickers in `gateway/data-plane/src/pipelines/chat/*/lib/shape.ts`.
export const TARGET_PROTOCOL_ROUTES: readonly TargetProtocolRouteSpec[] = [
  {
    optionId: 'openaiChatCompletionsTargetProtocol',
    source: 'openaiChatCompletions',
    defaultOrder: ['openaiChatCompletions', 'anthropicMessages', 'openaiResponses', 'geminiGenerateContent'],
  },
  {
    optionId: 'openaiResponsesTargetProtocol',
    source: 'openaiResponses',
    defaultOrder: ['openaiResponses', 'anthropicMessages', 'openaiChatCompletions', 'geminiGenerateContent'],
  },
  {
    optionId: 'anthropicMessagesTargetProtocol',
    source: 'anthropicMessages',
    defaultOrder: ['anthropicMessages', 'openaiResponses', 'openaiChatCompletions', 'geminiGenerateContent'],
  },
  {
    optionId: 'geminiGenerateContentTargetProtocol',
    source: 'geminiGenerateContent',
    defaultOrder: ['geminiGenerateContent', 'openaiChatCompletions', 'anthropicMessages', 'openaiResponses'],
  },
];

const TARGET_PROTOCOL_OPTION_ID_SET: ReadonlySet<string> = new Set(
  TARGET_PROTOCOL_ROUTES.map(route => route.optionId),
);

export const isTargetProtocolOptionId = (id: UpstreamOptionId): id is TargetProtocolOptionId =>
  TARGET_PROTOCOL_OPTION_ID_SET.has(id);

// Mirrors data-plane candidate filters: these four endpoints reject models
// without text output, whereas `geminiGenerateContent` also serves image-only
// generation models natively.
const TEXT_ONLY_ENDPOINTS: ReadonlySet<ModelEndpointKey> = new Set([
  'openaiCompletions',
  'openaiChatCompletions',
  'openaiResponses',
  'anthropicMessages',
]);

/**
 * - `common`: belongs to `general` or `messagesAndTools`; shown when at least
 *   one endpoint in `applicableEndpoints` (or any endpoint when omitted) is
 *   natively active on a model.
 * - `route-target`: target protocol routing selector on an endpoint group;
 *   shown only when the endpoint is non-native on a model AND at least two
 *   alternate targets are enabled.
 * - `target`: belongs to an endpoint group; shown only when that endpoint is
 *   natively active on a model.
 * - `translation-target`: belongs to an endpoint group; shown only when that
 *   endpoint is natively active AND at least one non-native chat route
 *   resolves to it.
 * - `source`: belongs to an endpoint group; shown whenever that endpoint can
 *   receive incoming requests for the model (natively or via translation).
 */
export type OptionVisibilityRole = 'common' | 'route-target' | 'target' | 'translation-target' | 'source';

export interface OptionVisibilityMeta {
  readonly role: OptionVisibilityRole;
  readonly applicableEndpoints?: readonly ModelEndpointKey[] | undefined;
  readonly requiredTranslationPairs?: readonly (readonly [source: ChatEndpointKey, target: ChatEndpointKey])[] | undefined;
  readonly requiresTextOutput?: boolean | undefined;
}

const BUDGET_TO_EFFORT_PAIRS: readonly (readonly [source: ChatEndpointKey, target: ChatEndpointKey])[] = [
  ['anthropicMessages', 'openaiChatCompletions'],
  ['anthropicMessages', 'openaiResponses'],
  ['geminiGenerateContent', 'openaiChatCompletions'],
  ['geminiGenerateContent', 'openaiResponses'],
];

export const UPSTREAM_OPTION_VISIBILITY: Readonly<Record<UpstreamOptionId, OptionVisibilityMeta>> = {
  // General
  usageCachedTokensAccounting: {
    role: 'common',
    applicableEndpoints: ['openaiCompletions', 'openaiChatCompletions', 'openaiResponses'],
    requiresTextOutput: true,
  },
  usageReasoningTokensAccounting: {
    role: 'common',
    applicableEndpoints: ['openaiChatCompletions', 'openaiResponses'],
    requiresTextOutput: true,
  },
  stripPromptCacheKey: {
    role: 'common',
    applicableEndpoints: ['openaiChatCompletions', 'openaiResponses'],
    requiresTextOutput: true,
  },
  forceBreakPrefixCache: {
    role: 'common',
    applicableEndpoints: CHAT_ENDPOINTS,
    requiresTextOutput: true,
  },
  onClientDisconnect: {
    role: 'common',
  },

  // Messages & tools
  instructionRole: {
    role: 'common',
    applicableEndpoints: CHAT_ENDPOINTS,
    requiresTextOutput: true,
  },
  inlineSystem: {
    role: 'common',
    applicableEndpoints: ['openaiChatCompletions', 'openaiResponses', 'anthropicMessages'],
    requiresTextOutput: true,
  },
  mergeConsecutiveSameRole: {
    role: 'common',
    applicableEndpoints: CHAT_ENDPOINTS,
    requiresTextOutput: true,
  },
  emptyToolsToolChoiceNone: {
    role: 'common',
    applicableEndpoints: CHAT_ENDPOINTS,
    requiresTextOutput: true,
  },
  minMaxTokens: {
    role: 'common',
    applicableEndpoints: CHAT_ENDPOINTS,
    requiresTextOutput: true,
  },
  assistantPrefill: {
    role: 'common',
    applicableEndpoints: CHAT_ENDPOINTS,
    requiresTextOutput: true,
  },
  budgetToEffortThresholds: {
    role: 'common',
    requiredTranslationPairs: BUDGET_TO_EFFORT_PAIRS,
    requiresTextOutput: true,
  },

  // OpenAI Chat Completions
  openaiChatCompletionsTargetProtocol: { role: 'route-target', requiresTextOutput: true },
  openaiChatCompletionsMaxTokensParam: { role: 'target', requiresTextOutput: true },
  openaiChatCompletionsDisableThinkingStyle: { role: 'target', requiresTextOutput: true },
  openaiChatCompletionsContinuousUsageStats: { role: 'target', requiresTextOutput: true },
  openaiChatCompletionsJsonSchemaFallback: { role: 'target', requiresTextOutput: true },
  openaiChatCompletionsStrictFieldWhitelist: { role: 'target', requiresTextOutput: true },
  openaiChatCompletionsToolResultMedia: { role: 'target', requiresTextOutput: true },
  openaiChatCompletionsCustomTools: { role: 'target', requiresTextOutput: true },

  // OpenAI Responses
  openaiResponsesTargetProtocol: { role: 'route-target', requiresTextOutput: true },
  openaiResponsesPersistentEffort: { role: 'source', requiresTextOutput: true },
  openaiResponsesStore: { role: 'target', requiresTextOutput: true },
  openaiResponsesDisableThinkingStyle: { role: 'target', requiresTextOutput: true },
  openaiResponsesCompaction: { role: 'target', requiresTextOutput: true },
  openaiResponsesWebSearch: { role: 'target', requiresTextOutput: true },
  openaiResponsesImageGeneration: { role: 'target', requiresTextOutput: true },
  openaiResponsesCollaboration: { role: 'target', requiresTextOutput: true },
  openaiResponsesCustomTools: { role: 'target', requiresTextOutput: true },
  openaiResponsesAgentMessages: { role: 'target', requiresTextOutput: true },
  openaiResponsesStandaloneToolOutput: { role: 'target', requiresTextOutput: true },
  openaiResponsesNullUnresolvedFunctionCallNamespace: { role: 'target', requiresTextOutput: true },

  // Anthropic Messages
  anthropicMessagesTargetProtocol: { role: 'route-target', requiresTextOutput: true },
  anthropicMessagesWebSearch: { role: 'target', requiresTextOutput: true },
  anthropicMessagesSafeguards: { role: 'target', requiresTextOutput: true },
  anthropicMessagesStripBillingAttribution: { role: 'source', requiresTextOutput: true },
  anthropicMessagesTopLevelUnionToolSchema: { role: 'target', requiresTextOutput: true },
  anthropicMessagesFallbackMaxTokens: { role: 'translation-target', requiresTextOutput: true },
  anthropicMessagesThinkingModeTranslation: { role: 'translation-target', requiresTextOutput: true },

  // Gemini GenerateContent
  geminiGenerateContentTargetProtocol: { role: 'route-target', requiresTextOutput: true },
  geminiGenerateContentWebSearch: { role: 'target' },
  geminiGenerateContentUrlContext: { role: 'target' },
  geminiGenerateContentThinkingControlStyle: { role: 'translation-target', requiresTextOutput: true },
  geminiGenerateContentMissingThoughtSignature: { role: 'translation-target', requiresTextOutput: true },
};

export interface TargetProtocolRouteInfo {
  readonly selectableTargets: readonly ChatEndpointKey[];
  readonly inheritedTarget: ChatEndpointKey | null;
  readonly inheritedSource: 'default' | 'upstream';
}

export interface UpstreamOptionVisibility {
  readonly visibleOptionIds: ReadonlySet<UpstreamOptionId>;
  readonly targetRoutes: Readonly<Partial<Record<TargetProtocolOptionId, TargetProtocolRouteInfo>>>;
  readonly showChatCompletionsPresets: boolean;
}

export const isEndpointNativelyActive = (
  profile: ModelOptionProfile,
  endpoint: ModelEndpointKey,
  supportsText: boolean,
): boolean => {
  if (profile.endpoints[endpoint] === undefined) return false;
  if (TEXT_ONLY_ENDPOINTS.has(endpoint) && !supportsText) return false;
  return true;
};

const isProtocolGroup = (group: UpstreamOptionGroupId): group is Exclude<UpstreamOptionGroupId, 'general' | 'messagesAndTools'> =>
  group !== 'general' && group !== 'messagesAndTools';

export const computeOptionVisibility = (
  profiles: readonly ModelOptionProfile[],
  scope: 'upstream' | 'model' = 'upstream',
  parentOverrides?: UpstreamOptionOverrides,
  localOverrides?: UpstreamOptionOverrides,
): UpstreamOptionVisibility => {
  const visibleOptionIds = new Set<UpstreamOptionId>();
  let showChatCompletionsPresets = false;

  const selectableTargetSets = new Map<TargetProtocolOptionId, Set<ChatEndpointKey>>();
  const inheritedTargetSets = new Map<TargetProtocolOptionId, Set<ChatEndpointKey>>();
  const inheritedSourceByRoute = new Map<TargetProtocolOptionId, 'default' | 'upstream'>();

  for (const profile of profiles) {
    const supportsText = modelSupportsTextOutput(profile);
    const hasActiveChat = supportsText && hasChatEndpoint(profile.endpoints);
    const activeIncomingEndpoints = new Set<ModelEndpointKey>();
    const activeTranslationPairs = new Set<string>();
    const activeTranslatedTargets = new Set<ChatEndpointKey>();

    for (const key of ENDPOINT_PROTOCOL_ORDER) {
      if (isEndpointNativelyActive(profile, key, supportsText)) activeIncomingEndpoints.add(key);
    }
    if (hasActiveChat) {
      for (const chatKey of CHAT_ENDPOINTS) activeIncomingEndpoints.add(chatKey);

      for (const route of TARGET_PROTOCOL_ROUTES) {
        if (isEndpointNativelyActive(profile, route.source, supportsText)) continue;
        const availableTargets = route.defaultOrder.filter(
          candidate => candidate !== route.source && isEndpointNativelyActive(profile, candidate, supportsText),
        );
        if (availableTargets.length === 0) continue;

        const defaultTarget = availableTargets[0]!;
        const rawUpstream = scope === 'model' ? parentOverrides?.[route.optionId] : undefined;
        const validUpstream = rawUpstream !== undefined && rawUpstream !== 'auto' && availableTargets.includes(rawUpstream)
          ? rawUpstream
          : undefined;
        const rawLocal = localOverrides?.[route.optionId];
        const validLocal = rawLocal !== undefined && rawLocal !== 'auto' && availableTargets.includes(rawLocal)
          ? rawLocal
          : undefined;
        const effectiveTarget = validLocal ?? validUpstream ?? defaultTarget;
        activeTranslationPairs.add(`${route.source}->${effectiveTarget}`);
        activeTranslatedTargets.add(effectiveTarget);

        // Only expose a routing selector when at least two alternate targets exist.
        if (availableTargets.length < 2) continue;

        visibleOptionIds.add(route.optionId);
        let targetSet = selectableTargetSets.get(route.optionId);
        if (!targetSet) {
          targetSet = new Set();
          selectableTargetSets.set(route.optionId, targetSet);
        }
        for (const candidate of availableTargets) targetSet.add(candidate);

        const inheritedTarget = scope === 'model' ? (validUpstream ?? defaultTarget) : defaultTarget;
        let inheritedSet = inheritedTargetSets.get(route.optionId);
        if (!inheritedSet) {
          inheritedSet = new Set();
          inheritedTargetSets.set(route.optionId, inheritedSet);
        }
        inheritedSet.add(inheritedTarget);
        if (scope === 'model' && validUpstream !== undefined) {
          inheritedSourceByRoute.set(route.optionId, 'upstream');
        }
      }
    }

    if (isEndpointNativelyActive(profile, 'openaiChatCompletions', supportsText)) {
      showChatCompletionsPresets = true;
    }

    for (const id of UPSTREAM_OPTION_IDS) {
      const meta = UPSTREAM_OPTION_VISIBILITY[id];
      const group = UPSTREAM_OPTION_SPECS[id].group;

      if (meta.role === 'route-target') continue;

      if (meta.role === 'common') {
        if (meta.requiresTextOutput === true && !supportsText) continue;
        if (meta.requiredTranslationPairs !== undefined) {
          const matchesPair = meta.requiredTranslationPairs.some(([source, target]) =>
            activeTranslationPairs.has(`${source}->${target}`));
          const effectiveAnthropicMode = localOverrides?.anthropicMessagesThinkingModeTranslation
            ?? (scope === 'model' ? parentOverrides?.anthropicMessagesThinkingModeTranslation : undefined)
            ?? 'auto';
          const effectiveGeminiStyle = localOverrides?.geminiGenerateContentThinkingControlStyle
            ?? (scope === 'model' ? parentOverrides?.geminiGenerateContentThinkingControlStyle : undefined)
            ?? 'auto';
          const matchesTargetThinkingConversion = id === 'budgetToEffortThresholds' && (
            (effectiveAnthropicMode !== 'auto' && activeTranslatedTargets.has('anthropicMessages'))
            || (effectiveGeminiStyle !== 'auto' && activeTranslatedTargets.has('geminiGenerateContent'))
          );
          if (matchesPair || matchesTargetThinkingConversion) {
            visibleOptionIds.add(id);
          }
          continue;
        }
        if (meta.applicableEndpoints === undefined) {
          visibleOptionIds.add(id);
          continue;
        }
        if (meta.applicableEndpoints.some(ep => isEndpointNativelyActive(profile, ep, supportsText))) {
          visibleOptionIds.add(id);
        }
        continue;
      }

      if (!isProtocolGroup(group)) continue;
      if (meta.requiresTextOutput === true && !supportsText) continue;

      if (meta.role === 'target' && isEndpointNativelyActive(profile, group, supportsText)) {
        visibleOptionIds.add(id);
      } else if (
        meta.role === 'translation-target'
        && isEndpointNativelyActive(profile, group, supportsText)
        && activeTranslatedTargets.has(group)
      ) {
        visibleOptionIds.add(id);
      } else if (meta.role === 'source' && activeIncomingEndpoints.has(group)) {
        visibleOptionIds.add(id);
      }
    }
  }

  // Keep universal options (such as `onClientDisconnect`) visible even when
  // an upstream has no models and no declared default endpoints yet.
  if (profiles.length === 0) {
    for (const id of UPSTREAM_OPTION_IDS) {
      const meta = UPSTREAM_OPTION_VISIBILITY[id];
      if (
        meta.role === 'common'
        && meta.applicableEndpoints === undefined
        && meta.requiredTranslationPairs === undefined
      ) {
        visibleOptionIds.add(id);
      }
    }
  }

  const targetRoutes: Partial<Record<TargetProtocolOptionId, TargetProtocolRouteInfo>> = {};
  for (const route of TARGET_PROTOCOL_ROUTES) {
    const allowedSet = selectableTargetSets.get(route.optionId);
    if (!allowedSet || allowedSet.size < 2) {
      visibleOptionIds.delete(route.optionId);
      continue;
    }
    const selectableTargets = CHAT_ENDPOINTS.filter(ep => allowedSet.has(ep));
    const inheritedSet = inheritedTargetSets.get(route.optionId);
    const inheritedTarget = inheritedSet?.size === 1 ? ([...inheritedSet][0] ?? null) : null;
    targetRoutes[route.optionId] = {
      selectableTargets,
      inheritedTarget,
      inheritedSource: inheritedSourceByRoute.get(route.optionId) ?? 'default',
    };
  }

  return { visibleOptionIds, targetRoutes, showChatCompletionsPresets };
};
