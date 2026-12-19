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
  // Most OpenAI-compatible custom upstreams reject `type: "custom"` tools on
  // Chat Completions and Responses; operators targeting official OpenAI can
  // switch these to `'native'` alongside the other compatibility shims.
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
  // `x-anthropic-billing-header:` from Claude Code clients is meaningful
  // only to the Anthropic subscription endpoint; strip it here so it
  // does not pollute the upstream's prompt-cache key.
  anthropicMessagesStripBillingAttribution: true,
  geminiGenerateContentWebSearch: 'shim',
  geminiGenerateContentUrlContext: 'shim',
};
