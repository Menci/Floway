import {
  hasChatEndpoint,
  modelSupportsTextOutput,
  UPSTREAM_OPTION_IDS,
  UPSTREAM_OPTION_SPECS,
  type ModelEndpointKey,
  type ModelMetadata,
  type UpstreamOptionGroupId,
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

/**
 * Visibility roles evaluated by `computeOptionVisibility`:
 * - `common`: cross-endpoint option; always shown when both `applicableEndpoints`
 *   and `requiredTranslationPairs` are omitted (unless `requiresTextOutput` is
 *   set), when `requiredTranslationPairs` is set and at least one listed
 *   `[source, target]` pair is an active effective translation route on a model
 *   (and `requiresTextOutput` holds), or when at least one listed
 *   `applicableEndpoints` entry is natively active on a model (and
 *   `requiresTextOutput` holds).
 * - `target`: endpoint-group option; shown only when its group's endpoint is
 *   natively active on a model (and `requiresTextOutput` holds when set).
 * - `route-target`: target protocol routing selector on an endpoint group;
 *   shown only on a text-chat model where the endpoint is non-native and
 *   at least two alternate chat targets are natively active.
 * - `translation-target`: endpoint-group option; shown only when its group's
 *   endpoint is natively active on a model and at least one non-native chat
 *   route resolves to it.
 * - `source`: endpoint-group option; shown when its group's endpoint is natively
 *   active or can receive translated text-chat requests (`CHAT_ENDPOINTS`,
 *   and `requiresTextOutput` holds when set).
 */
type CommonOptionVisibilityMeta =
  | {
    readonly role: 'common';
    readonly requiredTranslationPairs: readonly (readonly [source: ChatEndpointKey, target: ChatEndpointKey])[];
    readonly requiresTextOutput?: true | undefined;
  }
  | {
    readonly role: 'common';
    readonly applicableEndpoints?: readonly ModelEndpointKey[] | undefined;
    readonly requiresTextOutput?: true | undefined;
  };

interface ProtocolOptionVisibilityMeta {
  readonly role: 'target' | 'translation-target' | 'source' | 'route-target';
  readonly requiresTextOutput?: true | undefined;
}

type ProtocolOptionGroupId = Exclude<UpstreamOptionGroupId, 'general' | 'messagesAndTools'>;

type UpstreamOptionVisibilityTable = {
  readonly [K in UpstreamOptionId]: (typeof UPSTREAM_OPTION_SPECS)[K]['group'] extends ProtocolOptionGroupId
    ? ProtocolOptionVisibilityMeta
    : CommonOptionVisibilityMeta;
};

const BUDGET_TO_EFFORT_PAIRS: readonly (readonly [source: ChatEndpointKey, target: ChatEndpointKey])[] = [
  ['anthropicMessages', 'openaiChatCompletions'],
  ['anthropicMessages', 'openaiResponses'],
  ['geminiGenerateContent', 'openaiChatCompletions'],
  ['geminiGenerateContent', 'openaiResponses'],
];

const UPSTREAM_OPTION_VISIBILITY: UpstreamOptionVisibilityTable = {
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
  budgetToEffortThresholds: {
    role: 'common',
    requiredTranslationPairs: BUDGET_TO_EFFORT_PAIRS,
    requiresTextOutput: true,
  },

  // OpenAI Chat Completions
  openaiChatCompletionsTargetProtocol: { role: 'route-target' },
  openaiChatCompletionsMaxTokensParam: { role: 'target' },
  openaiChatCompletionsDisableThinkingStyle: { role: 'target' },
  openaiChatCompletionsContinuousUsageStats: { role: 'target' },
  openaiChatCompletionsJsonSchemaFallback: { role: 'target' },
  openaiChatCompletionsStrictFieldWhitelist: { role: 'target' },
  openaiChatCompletionsToolResultMedia: { role: 'target' },
  openaiChatCompletionsCustomTools: { role: 'target' },

  // OpenAI Responses
  openaiResponsesTargetProtocol: { role: 'route-target' },
  openaiResponsesPersistentEffort: { role: 'source' },
  openaiResponsesStore: { role: 'target' },
  openaiResponsesDisableThinkingStyle: { role: 'target' },
  openaiResponsesCompaction: { role: 'target' },
  openaiResponsesWebSearch: { role: 'target' },
  openaiResponsesImageGeneration: { role: 'target' },
  openaiResponsesCollaboration: { role: 'target' },
  openaiResponsesCustomTools: { role: 'target' },
  openaiResponsesAgentMessages: { role: 'target' },
  openaiResponsesStandaloneToolOutput: { role: 'target' },
  openaiResponsesNullUnresolvedFunctionCallNamespace: { role: 'target' },

  // Anthropic Messages
  anthropicMessagesTargetProtocol: { role: 'route-target' },
  anthropicMessagesWebSearch: { role: 'target' },
  anthropicMessagesSafeguards: { role: 'target' },
  anthropicMessagesStripBillingAttribution: { role: 'source' },
  anthropicMessagesFallbackMaxTokens: { role: 'translation-target' },

  // Gemini GenerateContent
  geminiGenerateContentTargetProtocol: { role: 'route-target' },
  geminiGenerateContentWebSearch: { role: 'target' },
  geminiGenerateContentUrlContext: { role: 'target' },
  geminiGenerateContentMissingThoughtSignature: { role: 'target', requiresTextOutput: true },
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

const isEndpointNativelyActive = (
  profile: ModelOptionProfile,
  endpoint: ModelEndpointKey,
  supportsText: boolean,
): boolean => {
  if (profile.endpoints[endpoint] === undefined) return false;
  if (TEXT_ONLY_ENDPOINTS.has(endpoint) && !supportsText) return false;
  return true;
};

const isProtocolGroup = (group: UpstreamOptionGroupId): group is ProtocolOptionGroupId =>
  group !== 'general' && group !== 'messagesAndTools';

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

  for (const id of UPSTREAM_OPTION_IDS) {
    const meta = UPSTREAM_OPTION_VISIBILITY[id];
    if (
      meta.role === 'common'
      && !('requiredTranslationPairs' in meta)
      && meta.applicableEndpoints === undefined
      && meta.requiresTextOutput !== true
    ) {
      visibleOptionIds.add(id);
    }
  }

  for (const profile of profiles) {
    const supportsText = modelSupportsTextOutput(profile);
    const hasActiveChat = supportsText && hasChatEndpoint(profile.endpoints);
    const translationTargetBySource = new Map<ChatEndpointKey, ChatEndpointKey>();
    const activeTranslationTargets = new Set<ChatEndpointKey>();
    if (hasActiveChat) {
      for (const optionId of TARGET_PROTOCOL_OPTION_IDS) {
        const spec = UPSTREAM_OPTION_SPECS[optionId];
        if (isEndpointNativelyActive(profile, spec.group, supportsText)) continue;
        const [, ...fallbackTargets] = spec.values;
        const availableTargets = fallbackTargets.filter(
          candidate => isEndpointNativelyActive(profile, candidate, supportsText),
        );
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

    if (isEndpointNativelyActive(profile, 'openaiChatCompletions', supportsText)) {
      showChatCompletionsPresets = true;
    }

    for (const id of UPSTREAM_OPTION_IDS) {
      if (visibleOptionIds.has(id)) continue;
      const meta = UPSTREAM_OPTION_VISIBILITY[id];
      const group = UPSTREAM_OPTION_SPECS[id].group;

      if (meta.role === 'route-target') continue;

      if (meta.role === 'common') {
        if (meta.requiresTextOutput === true && !supportsText) continue;
        if ('requiredTranslationPairs' in meta) {
          if (meta.requiredTranslationPairs.some(([source, target]) => translationTargetBySource.get(source) === target)) {
            visibleOptionIds.add(id);
          }
          continue;
        }
        if (
          meta.applicableEndpoints === undefined
          || meta.applicableEndpoints.some(ep => isEndpointNativelyActive(profile, ep, supportsText))
        ) {
          visibleOptionIds.add(id);
        }
        continue;
      }

      if (!isProtocolGroup(group)) {
        throw new Error(`Option "${id}" with role "${meta.role}" must belong to a protocol group, got "${group}".`);
      }

      if (meta.requiresTextOutput === true && !supportsText) continue;

      if (meta.role === 'target' && isEndpointNativelyActive(profile, group, supportsText)) {
        visibleOptionIds.add(id);
      } else if (meta.role === 'translation-target' && activeTranslationTargets.has(group)) {
        visibleOptionIds.add(id);
      } else if (meta.role === 'source' && (hasActiveChat || isEndpointNativelyActive(profile, group, supportsText))) {
        visibleOptionIds.add(id);
      }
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
