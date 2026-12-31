export {
  ACCEPT_ALL_AFFINITY_ANALYSIS,
  AffinityCodec,
  affinityIdentity,
  defineAffinityAnalysis,
  analyzeOptionalAffinity,
  type OptionalAffinity,
  isIncompatibleAffinityProjection,
  projectOpaqueBlobForTarget,
  projectOptionalAffinityBlob,
  targetCompatibilityIdentity,
  toOpaqueBlobAffinity,
  type AffinityEgressOptions,
  type AffinityUnwrapResult,
  type DecodedAffinityBlob,
  type OpaqueBlobIngressAction,
} from './lib/affinity.ts';
export {
  applyRulesToAnthropicMessages,
  applyRulesToGeminiGenerateContent,
  applyRulesToOpenAIChatCompletions,
  applyRulesToOpenAIResponses,
} from './lib/alias-rules.ts';
export {
  affinityCodecFor,
  sidecarCodecFactoryFor,
} from './lib/codecs.ts';
export {
  isAnthropicMessagesFirstOutputToken,
  isGeminiGenerateContentFirstOutputToken,
  isOpenAIChatCompletionsFirstOutputToken,
  isOpenAIResponsesFirstOutputToken,
} from './lib/first-output-token.ts';
export {
  hasOpaqueBlobAffinity,
  readOpaqueBlobAffinitySlots,
  stripOpaqueBlobAffinity,
  withOpaqueBlobAffinity,
  type OpaqueBlobAffinity,
} from './lib/opaque-blob-affinity.ts';
export { createPartAffinity } from './lib/part-affinity.ts';
export { hostedTurns } from './lib/hosted-turns.ts';
export { restoreLoweredStream } from './lib/lowering-stream.ts';
export { SidecarDomain } from './lib/sidecar-codec.ts';
export {
  clampMinMaxTokens,
  formatCacheBustMarker,
  joinTextValues,
  prependCacheBustLine,
} from './lib/shaping.ts';
export { shouldSerializeStreamItems } from './lib/stream-compatibility.ts';
export { executePairwiseTranslation } from './lib/translate.ts';
export { executeTranslatedCountTokens } from './lib/translated-count-tokens.ts';
export { inclusiveOpenAIUsage, latestBillableUsage, type OpenAIUsageAccounting } from './lib/usage.ts';
export {
  createEnforceStreamCompletenessStage,
  type StreamCompletenessTracker,
} from './stages/enforce-stream-completeness.ts';
export { createProjectAffinityIngressStage } from './stages/project-affinity-ingress.ts';
export { createSerializeStreamItemsStage } from './stages/serialize-stream-items.ts';
export { createStampAffinityEgressStage } from './stages/stamp-affinity-egress.ts';
export { createUnwrapAffinityStage } from './stages/unwrap-affinity.ts';
export {
  CHAT_ANTHROPIC_TARGET_REQUEST,
  CHAT_OPENAI_RESPONSES_TARGET_REQUEST,
  CHAT_TARGET_REQUEST,
  chatTargetPicker,
  countTokensTargetPicker,
  type ChatTargetApi,
} from './target.ts';
