import { DEFAULT_BUDGET_TO_EFFORT_THRESHOLDS, type UpstreamOptionDefaults } from '@floway-dev/upstream';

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
  usageCachedTokensAccounting: 'auto',
  usageReasoningTokensAccounting: 'auto',
  stripPromptCacheKey: false,
  forceBreakPrefixCache: false,
  onClientDisconnect: 'cancel',
  instructionRole: 'preserve',
  inlineSystem: 'rewrite-disallowed',
  mergeConsecutiveSameRole: false,
  emptyToolsToolChoiceNone: false,
  minMaxTokens: 0,
  assistantPrefill: 'allow',
  budgetToEffortThresholds: DEFAULT_BUDGET_TO_EFFORT_THRESHOLDS,
  openaiChatCompletionsTargetProtocol: 'auto',
  openaiChatCompletionsMaxTokensParam: 'max_completion_tokens',
  openaiChatCompletionsDisableThinkingStyle: 'effort-none',
  openaiChatCompletionsContinuousUsageStats: false,
  openaiChatCompletionsJsonSchemaFallback: 'native',
  openaiChatCompletionsStrictFieldWhitelist: 'none',
  openaiChatCompletionsToolResultMedia: 'hoist-to-user',
  openaiChatCompletionsCustomTools: 'native',
  openaiResponsesTargetProtocol: 'auto',
  openaiResponsesDisableThinkingStyle: 'effort-none',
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
  anthropicMessagesTargetProtocol: 'auto',
  anthropicMessagesWebSearch: 'native',
  anthropicMessagesSafeguards: 'native',
  anthropicMessagesStripBillingAttribution: false,
  anthropicMessagesTopLevelUnionToolSchema: 'envelope',
  anthropicMessagesFallbackMaxTokens: { preset: 'auto' },
  anthropicMessagesThinkingModeTranslation: 'auto',
  geminiGenerateContentTargetProtocol: 'auto',
  geminiGenerateContentWebSearch: 'native',
  geminiGenerateContentUrlContext: 'native',
  geminiGenerateContentThinkingControlStyle: 'auto',
  geminiGenerateContentMissingThoughtSignature: 'skip-sentinel',
};
