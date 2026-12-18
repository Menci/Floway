import type { UpstreamOptionDefaults } from '@floway-dev/upstream';

export const CHATGPT_DEFAULT_OPTIONS: UpstreamOptionDefaults = {
  vendorDialect: 'standard',
  streamItemSerialization: 'auto',
  usageCachedTokensAccounting: 'auto',
  stripPromptCacheKey: false,
  // Codex's OpenAI Responses Lite wire carries base instructions as leading developer
  // messages. Use the same representation for system-role input.
  // https://github.com/openai/codex/blob/1f17e7512f0e47625f2cad416f14870688a99814/codex-rs/core/src/client.rs#L829-L849
  instructionRole: 'developer',
  inlineSystem: 'keep',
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
  // ChatGPT's `/codex/responses` rejects requests that omit `store: false`.
  openaiResponsesStore: 'force-false',
  openaiResponsesPersistentEffort: { preset: 'off' },
  anthropicMessagesWebSearch: 'native',
  anthropicMessagesStripBillingAttribution: true,
  geminiGenerateContentWebSearch: 'native',
  geminiGenerateContentUrlContext: 'native',
};
