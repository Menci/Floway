import type { UpstreamOptionDefaults } from '@floway-dev/upstream';

export const VERTEX_DEFAULT_OPTIONS: UpstreamOptionDefaults = {
  vendorDialect: 'standard',
  streamItemSerialization: 'auto',
  usageCachedTokensAccounting: 'auto',
  stripPromptCacheKey: false,
  instructionRole: 'preserve',
  inlineSystem: 'keep',
  disableReasoningOnForcedToolChoice: false,
  emptyToolsToolChoiceNone: false,
  // Vertex's OpenAI-compatible endpoint does not support `type: "custom"` tools.
  openaiChatCompletionsCustomTools: 'shim',
  openaiResponsesCompaction: 'shim',
  openaiResponsesWebSearch: 'shim',
  openaiResponsesImageGeneration: 'shim',
  openaiResponsesCollaboration: 'shim',
  openaiResponsesCustomTools: 'shim',
  openaiResponsesAgentMessages: 'native',
  openaiResponsesStandaloneToolOutput: 'native',
  openaiResponsesNullUnresolvedFunctionCallNamespace: true,
  openaiResponsesStore: 'preserve',
  openaiResponsesPersistentEffort: { preset: 'off' },
  anthropicMessagesWebSearch: 'shim',
  anthropicMessagesStripBillingAttribution: true,
  geminiGenerateContentWebSearch: 'native',
  geminiGenerateContentUrlContext: 'native',
};
