import type { UpstreamOptionDefaults } from '@floway-dev/upstream';

export const VERTEX_DEFAULT_OPTIONS: UpstreamOptionDefaults = {
  vendorDialect: 'standard',
  usageCachedTokensAccounting: 'auto',
  stripPromptCacheKey: false,
  onClientDisconnect: 'cancel',
  instructionRole: 'preserve',
  inlineSystem: 'keep',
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
  anthropicMessagesSafeguards: 'shim',
  anthropicMessagesStripBillingAttribution: true,
  geminiGenerateContentWebSearch: 'native',
  geminiGenerateContentUrlContext: 'native',
};
