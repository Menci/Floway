export {
  AffinityCodec,
  affinityIdentity,
  defineAffinityRequest,
  incompatibleReasoningParts,
  isIncompatibleAffinityProjection,
  projectOptionalAffinityBlob,
  type AffinityEgressOptions,
  type AffinityRequestAnalysis,
  type DecodedAffinityBlob,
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
  chatAttemptTargetsSpaces,
  chatBodyResponseSlots,
  chatTranslatedResponseEdge,
  type ChatBodyDeps,
  type ChatBodyPipeline,
  type ChatPeerBodies,
} from './space.ts';
export {
  createEnforceStreamCompletenessStage,
  type StreamCompletenessTracker,
} from './stages/enforce-stream-completeness.ts';
export { enterChatBodyStage } from './stages/enter-body.ts';
export { createResolveAffinityStage } from './stages/resolve-affinity.ts';
export {
  serializeAnthropicMessagesStream,
  serializeOpenAIResponsesStream,
  shouldSerializeStreamItems,
} from './lib/stream-compatibility.ts';
export { chatTargetPicker } from './lib/target-picker.ts';
export { executePairwiseTranslation } from './lib/translate.ts';
export { reshapeTranslatedCountTokens } from './lib/translated-count-tokens.ts';
