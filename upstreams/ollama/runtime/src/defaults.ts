import { DEFAULT_BUDGET_TO_EFFORT_THRESHOLDS, type UpstreamOptionDefaults } from '@floway-dev/upstream';

export const OLLAMA_DEFAULT_OPTIONS: UpstreamOptionDefaults = {
  usageCachedTokensAccounting: 'auto',
  usageReasoningTokensAccounting: 'auto',
  stripPromptCacheKey: false,
  forceBreakPrefixCache: false,
  onClientDisconnect: 'cancel',
  instructionRole: 'preserve',
  inlineSystem: 'keep',
  mergeConsecutiveSameRole: false,
  emptyToolsToolChoiceNone: false,
  minMaxTokens: 0,
  budgetToEffortThresholds: DEFAULT_BUDGET_TO_EFFORT_THRESHOLDS,
  openaiChatCompletionsTargetProtocol: 'auto',
  openaiChatCompletionsMaxTokensParam: 'max_completion_tokens',
  openaiChatCompletionsDisableThinkingStyle: 'effort-none',
  openaiChatCompletionsStreamUsage: 'include-usage',
  openaiChatCompletionsJsonSchemaFallback: 'native',
  openaiChatCompletionsStrictFieldWhitelist: 'none',
  openaiChatCompletionsToolResultMedia: 'hoist-to-user',
  // Ollama does not support OpenAI `type: "custom"` tools on either
  // Chat Completions or Responses.
  openaiChatCompletionsCustomTools: 'shim',
  openaiResponsesTargetProtocol: 'auto',
  openaiResponsesDisableThinkingStyle: 'effort-none',
  openaiResponsesCompaction: 'shim',
  openaiResponsesWebSearch: 'shim',
  openaiResponsesImageGeneration: 'shim',
  openaiResponsesCollaboration: 'shim',
  openaiResponsesCustomTools: 'shim',
  openaiResponsesAgentMessages: 'native',
  openaiResponsesStandaloneToolOutput: 'native',
  openaiResponsesNullUnresolvedFunctionCallNamespace: true,
  // As of October 2026, Ollama silently ignores `previous_response_id`.
  // So a subsequent turn would look like a fresh context with no history to models.
  // There is no point to request stateful mode from Ollama.
  openaiResponsesStore: 'force-false',
  openaiResponsesPersistentEffort: { preset: 'off' },
  anthropicMessagesTargetProtocol: 'auto',
  anthropicMessagesWebSearch: 'shim',
  anthropicMessagesSafeguards: 'shim',
  anthropicMessagesStripBillingAttribution: true,
  anthropicMessagesFallbackMaxTokens: { preset: 'auto' },
  geminiGenerateContentTargetProtocol: 'auto',
  geminiGenerateContentWebSearch: 'shim',
  geminiGenerateContentUrlContext: 'shim',
  geminiGenerateContentMissingThoughtSignature: 'skip-sentinel',
};
