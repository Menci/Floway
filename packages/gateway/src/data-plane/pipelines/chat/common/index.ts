export {
  ACCEPT_ALL_AFFINITY_ANALYSIS,
  AffinityCodec,
  affinityIdentity,
  defineAffinityAnalysis,
  incompatibleReasoningParts,
  isIncompatibleAffinityProjection,
  projectOpaqueBlobForTarget,
  projectOptionalAffinityBlob,
  targetCompatibilityIdentity,
  toOpaqueBlobAffinity,
  type AffinityCandidateAnalysis,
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
  collectStream,
  type StreamCollector,
} from './lib/collect.ts';
export {
  isAnthropicMessagesFirstOutputToken,
  isGeminiGenerateContentFirstOutputToken,
  isOpenAIChatCompletionsFirstOutputToken,
  isOpenAIResponsesFirstOutputToken,
} from './lib/first-output-token.ts';
export { SidecarDomain } from './lib/sidecar-codec.ts';
export {
  openaiStreamUsageSpace,
  type OpenAIStreamUsageRequest,
} from './space.ts';
export {
  CHAT_ANTHROPIC_TARGET_REQUEST,
  CHAT_TARGET_REQUEST,
  chatTranslatedResponseEdge,
  type ChatCountTokensTargetPipelines,
  type ChatTargetPipeline,
  type ChatTargetPipelines,
} from './target.ts';
export { createEncodeDualModeChatHttpStage } from './stages/encode-http.ts';
export {
  createEnforceStreamCompletenessStage,
  type StreamCompletenessTracker,
} from './stages/enforce-stream-completeness.ts';
export { createProjectAffinityIngressStage } from './stages/project-affinity-ingress.ts';
export { createSerializeStreamItemsStage } from './stages/serialize-stream-items.ts';
export { createUnwrapAffinityStage } from './stages/unwrap-affinity.ts';
export {
  serializeAnthropicMessagesStream,
  serializeOpenAIResponsesStream,
  shouldSerializeStreamItems,
} from './lib/stream-compatibility.ts';
export { chatTargetPicker } from './lib/target-picker.ts';
export { executePairwiseTranslation } from './lib/translate.ts';
export { reshapeTranslatedCountTokens } from './lib/translated-count-tokens.ts';
