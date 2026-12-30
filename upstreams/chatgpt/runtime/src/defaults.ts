import { DEFAULT_BUDGET_TO_EFFORT_THRESHOLDS, type UpstreamOptionDefaults } from '@floway-dev/upstream';

export const CHATGPT_DEFAULT_OPTIONS: UpstreamOptionDefaults = {
  usageCachedTokensAccounting: 'auto',
  usageReasoningTokensAccounting: 'auto',
  stripPromptCacheKey: false,
  forceBreakPrefixCache: false,
  onClientDisconnect: 'cancel',
  // Codex's OpenAI Responses Lite wire carries base instructions as leading developer
  // messages. Use the same representation for system-role input.
  // https://github.com/openai/codex/blob/1f17e7512f0e47625f2cad416f14870688a99814/codex-rs/core/src/client.rs#L829-L849
  instructionRole: 'developer',
  inlineSystem: 'keep',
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
  // ChatGPT's `/codex/responses` backend does not serve the Responses hosted
  // `image_generation` tool; Codex dispatches image generation through
  // standalone `/codex/images/*` endpoints. Default to Floway's shim so
  // hosted `image_generation` requests route through the image pipeline
  // (including ChatGPT's own `gpt-image-2`).
  // https://github.com/openai/codex/blob/8eb11e410dab255ba2cb9ab4545b73e4805a3e1a/codex-rs/core/src/tools/spec_plan.rs#L986-L1016
  // https://github.com/openai/codex/blob/8eb11e410dab255ba2cb9ab4545b73e4805a3e1a/codex-rs/ext/image-generation/src/backend.rs#L81-L120
  openaiResponsesImageGeneration: 'shim',
  openaiResponsesCollaboration: 'shim',
  openaiResponsesCustomTools: 'native',
  openaiResponsesAgentMessages: 'native',
  openaiResponsesStandaloneToolOutput: 'native',
  openaiResponsesNullUnresolvedFunctionCallNamespace: true,
  // ChatGPT's `/codex/responses` rejects requests that omit `store: false`.
  openaiResponsesStore: 'force-false',
  openaiResponsesPersistentEffort: { preset: 'off' },
  anthropicMessagesTargetProtocol: 'auto',
  anthropicMessagesWebSearch: 'native',
  anthropicMessagesSafeguards: 'shim',
  anthropicMessagesStripBillingAttribution: true,
  anthropicMessagesTopLevelUnionToolSchema: 'envelope',
  anthropicMessagesFallbackMaxTokens: { preset: 'auto' },
  anthropicMessagesThinkingModeTranslation: 'auto',
  geminiGenerateContentTargetProtocol: 'auto',
  geminiGenerateContentWebSearch: 'native',
  geminiGenerateContentUrlContext: 'native',
  geminiGenerateContentThinkingControlStyle: 'auto',
  geminiGenerateContentMissingThoughtSignature: 'skip-sentinel',
};
