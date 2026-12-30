import {
  hasChatEndpoint,
  modelSupportsTextOutput,
  UPSTREAM_OPTION_IDS,
  UPSTREAM_OPTION_SPECS,
  type ModelEndpointKey,
  type ModelMetadata,
  type UpstreamOptionGroupId,
  type UpstreamOptionId,
} from '@floway-dev/upstream-shared';

export type ModelOptionProfile = Readonly<Pick<ModelMetadata, 'kind' | 'endpoints' | 'generation'>>;

const CHAT_ENDPOINTS: readonly ModelEndpointKey[] = [
  'openaiChatCompletions',
  'openaiResponses',
  'anthropicMessages',
  'geminiGenerateContent',
];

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
 * - `source`: endpoint-group option; shown when its group's endpoint is natively
 *   active or can receive translated text-chat requests (`CHAT_ENDPOINTS`).
 */
interface CommonOptionVisibilityMeta {
  readonly role: 'common';
  readonly applicableEndpoints?: readonly ModelEndpointKey[] | undefined;
  readonly requiresTextOutput?: true | undefined;
}

interface ProtocolOptionVisibilityMeta {
  readonly role: 'target' | 'source';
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
  openaiChatCompletionsMaxTokensParam: { role: 'target' },
  openaiChatCompletionsDisableThinkingStyle: { role: 'target' },
  openaiChatCompletionsContinuousUsageStats: { role: 'target' },
  openaiChatCompletionsJsonSchemaFallback: { role: 'target' },
  openaiChatCompletionsStrictFieldWhitelist: { role: 'target' },
  openaiChatCompletionsCustomTools: { role: 'target' },

  // OpenAI Responses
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
  anthropicMessagesWebSearch: { role: 'target' },
  anthropicMessagesSafeguards: { role: 'target' },
  anthropicMessagesStripBillingAttribution: { role: 'source' },

  // Gemini GenerateContent
  geminiGenerateContentWebSearch: { role: 'target' },
  geminiGenerateContentUrlContext: { role: 'target' },
};

interface UpstreamOptionVisibility {
  readonly visibleOptionIds: ReadonlySet<UpstreamOptionId>;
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
): UpstreamOptionVisibility => {
  const visibleOptionIds = new Set<UpstreamOptionId>();
  let showChatCompletionsPresets = false;

  for (const id of UPSTREAM_OPTION_IDS) {
    const meta = UPSTREAM_OPTION_VISIBILITY[id];
    if (meta.role === 'common' && meta.applicableEndpoints === undefined && meta.requiresTextOutput !== true) {
      visibleOptionIds.add(id);
    }
  }

  for (const profile of profiles) {
    const supportsText = modelSupportsTextOutput(profile);
    const hasActiveChat = supportsText && hasChatEndpoint(profile.endpoints);

    if (isEndpointNativelyActive(profile, 'openaiChatCompletions', supportsText)) {
      showChatCompletionsPresets = true;
    }

    for (const id of UPSTREAM_OPTION_IDS) {
      if (visibleOptionIds.has(id)) continue;
      const meta = UPSTREAM_OPTION_VISIBILITY[id];
      const group = UPSTREAM_OPTION_SPECS[id].group;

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

  return { visibleOptionIds, showChatCompletionsPresets };
};
