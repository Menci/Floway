import { DEFAULT_BUDGET_TO_EFFORT_THRESHOLDS, type UpstreamOptionDefaults } from '@floway-dev/upstream';

export const KIMI_CODE_DEFAULT_OPTIONS: UpstreamOptionDefaults = {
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
  assistantPrefill: 'allow',
  budgetToEffortThresholds: DEFAULT_BUDGET_TO_EFFORT_THRESHOLDS,
  openaiChatCompletionsTargetProtocol: 'auto',
  openaiChatCompletionsMaxTokensParam: 'max_completion_tokens',
  openaiChatCompletionsDisableThinkingStyle: 'effort-none',
  openaiChatCompletionsContinuousUsageStats: false,
  openaiChatCompletionsJsonSchemaFallback: 'native',
  openaiChatCompletionsStrictFieldWhitelist: 'none',
  openaiChatCompletionsToolResultMedia: 'hoist-to-user',
  openaiChatCompletionsCustomTools: 'shim',
  openaiResponsesTargetProtocol: 'auto',
  openaiResponsesDisableThinkingStyle: 'effort-none',
  openaiResponsesCompaction: 'shim',
  openaiResponsesWebSearch: 'shim',
  openaiResponsesImageGeneration: 'shim',
  openaiResponsesCollaboration: 'shim',
  // The Responses endpoint only accepts `custom` tools named `apply_patch`
  // with `format: { type: "grammar", syntax: "lark" }`, rejecting other custom
  // tools such as Codex Code Mode's `exec` ("Unsupported custom tool: 'exec'.
  // Only 'apply_patch' is supported.") as well as `text`/`regex`/omitted
  // formats. Even on `apply_patch`, Kimi internally wraps the argument as a
  // JSON `{"arg1": ...}` call and leaks that wrapper in input deltas.
  // https://github.com/openai/codex/blob/4d15794336668d6098c0e36eb8e96cbbbfdb1d2d/codex-rs/core/src/tools/code_mode/execute_spec.rs
  openaiResponsesCustomTools: 'shim',
  // The Responses endpoint rejects an `agent_message` input item outright
  // ("input.0: item type \"agent_message\" is not supported"), so a Codex
  // sub-agent task never reaches the model without the lowering.
  // https://github.com/openai/codex/blob/0a2eb4696c26ac33204bcd255721ab30220a4774/codex-rs/protocol/src/models.rs#L1036-L1046
  openaiResponsesAgentMessages: 'shim',
  // The Responses endpoint rejects a `function_call_output` without `call_id`
  // ("Invalid request: tool_call_id  is not found"), so Codex-injected context
  // such as the `/goal` objective fails the whole request without the lowering.
  // https://github.com/openai/codex/issues/43515
  openaiResponsesStandaloneToolOutput: 'shim',
  openaiResponsesNullUnresolvedFunctionCallNamespace: true,
  openaiResponsesStore: 'preserve',
  openaiResponsesPersistentEffort: { preset: 'off' },
  anthropicMessagesTargetProtocol: 'auto',
  anthropicMessagesWebSearch: 'shim',
  anthropicMessagesSafeguards: 'shim',
  anthropicMessagesStripBillingAttribution: true,
  anthropicMessagesTopLevelUnionToolSchema: 'envelope',
  anthropicMessagesFallbackMaxTokens: { preset: 'auto' },
  anthropicMessagesThinkingModeTranslation: 'auto',
  geminiGenerateContentTargetProtocol: 'auto',
  geminiGenerateContentWebSearch: 'shim',
  geminiGenerateContentUrlContext: 'shim',
  geminiGenerateContentThinkingControlStyle: 'auto',
  geminiGenerateContentMissingThoughtSignature: 'skip-sentinel',
};
