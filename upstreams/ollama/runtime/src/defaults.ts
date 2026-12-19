import type { UpstreamOptionDefaults } from '@floway-dev/upstream';

export const OLLAMA_DEFAULT_OPTIONS: UpstreamOptionDefaults = {
  vendorDialect: 'standard',
  streamItemSerialization: 'auto',
  usageCachedTokensAccounting: 'auto',
  stripPromptCacheKey: false,
  instructionRole: 'preserve',
  inlineSystem: 'keep',
  disableReasoningOnForcedToolChoice: false,
  emptyToolsToolChoiceNone: false,
  // Ollama does not support OpenAI `type: "custom"` tools on either
  // Chat Completions or Responses.
  openaiChatCompletionsCustomTools: 'shim',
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
  anthropicMessagesWebSearch: 'shim',
  anthropicMessagesStripBillingAttribution: true,
  geminiGenerateContentWebSearch: 'shim',
  geminiGenerateContentUrlContext: 'shim',
};
