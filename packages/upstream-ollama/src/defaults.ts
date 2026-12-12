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
  openaiResponsesCompaction: 'shim',
  openaiResponsesWebSearch: 'shim',
  openaiResponsesImageGeneration: 'shim',
  openaiResponsesCollaboration: 'shim',
  openaiResponsesCustomTools: 'native',
  openaiResponsesAgentMessages: 'native',
  openaiResponsesStandaloneToolOutput: 'native',
  openaiResponsesNullUnresolvedFunctionCallNamespace: true,
  // As of October 2026, Ollama silently ignores `previous_response_id`.
  // So a subsequent turn would look like a fresh context with no history to models.
  // There is no point to request stateful mode from Ollama.
  openaiResponsesStore: 'force-false',
  anthropicMessagesWebSearch: 'shim',
  anthropicMessagesStripBillingAttribution: true,
};
