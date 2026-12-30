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
 * - `common`: cross-endpoint option; always shown when `applicableEndpoints` is
 *   omitted (unless `requiresTextOutput` is set), or when at least one listed
 *   endpoint is natively active on a model (and `requiresTextOutput` holds).
 * - `target`: endpoint-group option; shown only when its group's endpoint is
 *   natively active on a model.
 * - `route-target`: target protocol routing selector on an endpoint group;
 *   shown only when the endpoint is non-native on a model AND at least two
 *   alternate targets are enabled.
 * - `source`: endpoint-group option; shown when its group's endpoint is natively
 *   active or can receive translated text-chat requests (`CHAT_ENDPOINTS`).
 */
interface CommonOptionVisibilityMeta {
  readonly role: 'common';
  readonly applicableEndpoints?: readonly ModelEndpointKey[] | undefined;
  readonly requiresTextOutput?: true | undefined;
}

interface ProtocolOptionVisibilityMeta {
  readonly role: 'target' | 'source' | 'route-target';
}

type ProtocolOptionGroupId = Exclude<UpstreamOptionGroupId, 'general' | 'messagesAndTools'>;

type UpstreamOptionVisibilityTable = {
  readonly [K in UpstreamOptionId]: (typeof UPSTREAM_OPTION_SPECS)[K]['group'] extends ProtocolOptionGroupId
    ? ProtocolOptionVisibilityMeta
    : CommonOptionVisibilityMeta;
};

const UPSTREAM_OPTION_VISIBILITY: UpstreamOptionVisibilityTable = {
  // General
  usageCachedTokensAccounting: {
    role: 'common',
    applicableEndpoints: ['openaiCompletions', 'openaiChatCompletions', 'openaiResponses'],
    requiresTextOutput: true,
  },
  stripPromptCacheKey: {
    role: 'common',
    applicableEndpoints: ['openaiChatCompletions', 'openaiResponses'],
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
  emptyToolsToolChoiceNone: {
    role: 'common',
    applicableEndpoints: CHAT_ENDPOINTS,
    requiresTextOutput: true,
  },

  // OpenAI Chat Completions
  openaiChatCompletionsTargetProtocol: { role: 'route-target' },
  openaiChatCompletionsMaxTokensParam: { role: 'target' },
  openaiChatCompletionsDisableThinkingStyle: { role: 'target' },
  openaiChatCompletionsContinuousUsageStats: { role: 'target' },
  openaiChatCompletionsJsonSchemaFallback: { role: 'target' },
  openaiChatCompletionsStrictFieldWhitelist: { role: 'target' },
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

  // Gemini GenerateContent
  geminiGenerateContentTargetProtocol: { role: 'route-target' },
  geminiGenerateContentWebSearch: { role: 'target' },
  geminiGenerateContentUrlContext: { role: 'target' },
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
  scope: 'upstream' | 'model' = 'upstream',
  parentOverrides?: UpstreamOptionOverrides,
): UpstreamOptionVisibility => {
  const visibleOptionIds = new Set<UpstreamOptionId>();
  let showChatCompletionsPresets = false;

  const selectableTargetSets = new Map<TargetProtocolOptionId, Set<ChatEndpointKey>>();
  const inheritedTargetSets = new Map<TargetProtocolOptionId, Set<ChatEndpointKey>>();
  const inheritedSourceByRoute = new Map<TargetProtocolOptionId, 'default' | 'upstream'>();

  for (const id of UPSTREAM_OPTION_IDS) {
    const meta = UPSTREAM_OPTION_VISIBILITY[id];
    if (meta.role === 'common' && meta.applicableEndpoints === undefined && meta.requiresTextOutput !== true) {
      visibleOptionIds.add(id);
    }
  }

  for (const profile of profiles) {
    const supportsText = modelSupportsTextOutput(profile);
    const hasActiveChat = supportsText && hasChatEndpoint(profile.endpoints);
    if (hasActiveChat) {
      for (const route of TARGET_PROTOCOL_ROUTES) {
        if (isEndpointNativelyActive(profile, route.source, supportsText)) continue;
        const availableTargets = route.defaultOrder.filter(
          candidate => candidate !== route.source && isEndpointNativelyActive(profile, candidate, supportsText),
        );
        // Only expose a routing selector when at least two alternate targets exist.
        if (availableTargets.length < 2) continue;

        const defaultTarget = availableTargets[0]!;
        const rawUpstream = scope === 'model' ? parentOverrides?.[route.optionId] : undefined;
        const validUpstream = rawUpstream !== undefined && rawUpstream !== 'auto' && availableTargets.includes(rawUpstream)
          ? rawUpstream
          : undefined;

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
      if (visibleOptionIds.has(id)) continue;
      const meta = UPSTREAM_OPTION_VISIBILITY[id];
      const group = UPSTREAM_OPTION_SPECS[id].group;

      if (meta.role === 'route-target') continue;

      if (meta.role === 'common') {
        if (meta.requiresTextOutput === true && !supportsText) continue;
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

      if (meta.role === 'target' && isEndpointNativelyActive(profile, group, supportsText)) {
        visibleOptionIds.add(id);
      } else if (meta.role === 'source' && (hasActiveChat || isEndpointNativelyActive(profile, group, supportsText))) {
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
