import type { UpstreamOptionDefaults } from '@floway-dev/upstream';

// Exhaustive option defaults for configurable custom HTTP upstreams.
export const CUSTOM_DEFAULT_OPTIONS: UpstreamOptionDefaults = {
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
  openaiResponsesStore: 'preserve',
  anthropicMessagesWebSearch: 'shim',
  // `x-anthropic-billing-header:` from Claude Code clients is meaningful
  // only to the Anthropic subscription endpoint; strip it here so it
  // does not pollute the upstream's prompt-cache key.
  anthropicMessagesStripBillingAttribution: true,
};
