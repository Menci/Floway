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
  CHAT_ANTHROPIC_BODY_REQUEST,
  CHAT_BODY_REQUEST,
  CHAT_BODY_RESPONSE,
  chatBodyResponseSlots,
  chatTranslatedResponseEdge,
  type ChatBodyDeps,
  type ChatBodyPipeline,
  type ChatPeerBodies,
} from './body.ts';
export {
  createEnforceStreamCompletenessStage,
  type StreamCompletenessTracker,
} from './stages/enforce-stream-completeness.ts';
export {
  createProjectAffinityIngressStage,
  type ProjectAffinityIngressStageOptions,
} from './stages/project-affinity-ingress.ts';
export {
  createUnwrapAffinityStage,
  type AffinityUnwrapScope,
  type UnwrapAffinityStageOptions,
} from './stages/unwrap-affinity.ts';
export {
  serializeAnthropicMessagesStream,
  serializeOpenAIResponsesStream,
  shouldSerializeStreamItems,
} from './lib/stream-compatibility.ts';
export { chatTargetPicker } from './lib/target-picker.ts';
export { executePairwiseTranslation } from './lib/translate.ts';
export { reshapeTranslatedCountTokens } from './lib/translated-count-tokens.ts';
