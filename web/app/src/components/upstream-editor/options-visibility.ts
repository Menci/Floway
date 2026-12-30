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

const CHAT_ENDPOINTS: readonly ModelEndpointKey[] = [
  'openaiChatCompletions',
  'openaiResponses',
  'anthropicMessages',
  'geminiGenerateContent',
];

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
 * - `target`: belongs to an endpoint group; shown only when that endpoint is
 *   natively active on a model.
 * - `source`: belongs to an endpoint group; shown whenever that endpoint can
 *   receive incoming requests for the model (natively or via translation).
 */
export type OptionVisibilityRole = 'common' | 'target' | 'source';

export interface OptionVisibilityMeta {
  readonly role: OptionVisibilityRole;
  readonly applicableEndpoints?: readonly ModelEndpointKey[] | undefined;
  readonly requiresTextOutput?: boolean | undefined;
}

export const UPSTREAM_OPTION_VISIBILITY: Readonly<Record<UpstreamOptionId, OptionVisibilityMeta>> = {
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
  openaiChatCompletionsMaxTokensParam: { role: 'target', requiresTextOutput: true },
  openaiChatCompletionsDisableThinkingStyle: { role: 'target', requiresTextOutput: true },
  openaiChatCompletionsContinuousUsageStats: { role: 'target', requiresTextOutput: true },
  openaiChatCompletionsJsonSchemaFallback: { role: 'target', requiresTextOutput: true },
  openaiChatCompletionsStrictFieldWhitelist: { role: 'target', requiresTextOutput: true },
  openaiChatCompletionsCustomTools: { role: 'target', requiresTextOutput: true },

  // OpenAI Responses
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
  anthropicMessagesWebSearch: { role: 'target', requiresTextOutput: true },
  anthropicMessagesSafeguards: { role: 'target', requiresTextOutput: true },
  anthropicMessagesStripBillingAttribution: { role: 'source', requiresTextOutput: true },

  // Gemini GenerateContent
  geminiGenerateContentWebSearch: { role: 'target' },
  geminiGenerateContentUrlContext: { role: 'target' },
};

export interface UpstreamOptionVisibility {
  readonly visibleOptionIds: ReadonlySet<UpstreamOptionId>;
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
): UpstreamOptionVisibility => {
  const visibleOptionIds = new Set<UpstreamOptionId>();
  let showChatCompletionsPresets = false;

  for (const profile of profiles) {
    const supportsText = modelSupportsTextOutput(profile);
    const hasActiveChat = supportsText && hasChatEndpoint(profile.endpoints);
    const activeIncomingEndpoints = new Set<ModelEndpointKey>();

    for (const key of ENDPOINT_PROTOCOL_ORDER) {
      if (isEndpointNativelyActive(profile, key, supportsText)) activeIncomingEndpoints.add(key);
    }
    if (hasActiveChat) {
      for (const chatKey of CHAT_ENDPOINTS) activeIncomingEndpoints.add(chatKey);
    }

    if (isEndpointNativelyActive(profile, 'openaiChatCompletions', supportsText)) {
      showChatCompletionsPresets = true;
    }

    for (const id of UPSTREAM_OPTION_IDS) {
      const meta = UPSTREAM_OPTION_VISIBILITY[id];
      const group = UPSTREAM_OPTION_SPECS[id].group;

      if (meta.role === 'common') {
        if (meta.requiresTextOutput === true && !supportsText) continue;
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
      if (meta.role === 'common' && meta.applicableEndpoints === undefined) {
        visibleOptionIds.add(id);
      }
    }
  }

  return { visibleOptionIds, showChatCompletionsPresets };
};
