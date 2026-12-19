import type { UpstreamOptionDefaults } from '@floway-dev/upstream';

// Exhaustive option defaults for Claude.ai (Claude Code) subscription
// upstreams.
//
// * Hosted-tool options stay native — Claude Code's Anthropic Messages
//   passthrough forwards caller bytes verbatim, so a gateway-side shim would
//   silently rewrite a request the operator deliberately let through unchanged.
// * `openaiResponsesCompaction` defaults to `shim`: Anthropic Messages has no
//   /responses/compact concept, and the shim is what synthesizes a
//   `response.compaction` envelope for callers that expect one.
// * `anthropicMessagesStripBillingAttribution` defaults off: the
//   `x-anthropic-billing-header:` block from Claude Code clients IS the input
//   Anthropic reads to bill the request against the user's subscription.
//   Stripping it here would route billing away from the user's plan.
export const CLAUDE_CODE_DEFAULT_OPTIONS: UpstreamOptionDefaults = {
  vendorDialect: 'standard',
  streamItemSerialization: 'auto',
  usageCachedTokensAccounting: 'auto',
  stripPromptCacheKey: false,
  instructionRole: 'preserve',
  inlineSystem: 'rewrite-disallowed',
  disableReasoningOnForcedToolChoice: false,
  emptyToolsToolChoiceNone: false,
  openaiChatCompletionsCustomTools: 'native',
  openaiResponsesCompaction: 'shim',
  openaiResponsesWebSearch: 'native',
  openaiResponsesImageGeneration: 'native',
  openaiResponsesCollaboration: 'shim',
  openaiResponsesCustomTools: 'native',
  openaiResponsesAgentMessages: 'native',
  openaiResponsesStandaloneToolOutput: 'native',
  openaiResponsesNullUnresolvedFunctionCallNamespace: true,
  openaiResponsesStore: 'preserve',
  openaiResponsesPersistentEffort: { preset: 'off' },
  anthropicMessagesWebSearch: 'native',
  anthropicMessagesStripBillingAttribution: false,
  geminiGenerateContentWebSearch: 'native',
  geminiGenerateContentUrlContext: 'native',
};
