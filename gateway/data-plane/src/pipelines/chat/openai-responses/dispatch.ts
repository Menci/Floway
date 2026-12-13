import {
  projectOpenAIResponsesAffinityIngress,
  unwrapOpenAIResponsesAffinity,
} from './lib/affinity.ts';
import {
  openaiResponsesMissingModelError,
  openaiResponsesRoutingUnavailableError,
  openaiResponsesUnsupportedModelError,
} from './lib/errors.ts';
import { openaiResponsesTargetPicker } from './lib/shape.ts';
import { createPrioritizeOpenAIResponsesLinkedCandidatesStage } from './stages/prioritize-linked-candidates.ts';
import { routeOpenAIResponsesTargetStage } from './stages/route-target.ts';
import { runOpenAIResponsesHostedToolsStage } from './stages/run-hosted-tools/index.ts';
import { shimOpenAIResponsesCompactStage } from './stages/shim-compact.ts';
import { stampOpenAIResponsesAffinityEgressStage } from './stages/stamp-affinity-egress.ts';
import { openaiResponsesTarget } from './target.ts';
import {
  createResolveCandidatesStage,
  GATEWAY_CORE_RESPONSE,
  gatewaySpace,
  runFailoverStage,
} from '../../common/index.ts';
import { anthropicMessagesTarget } from '../anthropic-messages/target.ts';
import {
  affinityCodecFor,
  applyChatTranslationDumpStage,
  CHAT_OPENAI_RESPONSES_TARGET_REQUEST,
  chatTranslationSpace,
  createProjectAffinityIngressStage,
  createSerializeStreamItemsStage,
  createUnwrapAffinityStage,
} from '../common/index.ts';
import { geminiGenerateContentTarget } from '../gemini-generate-content/target.ts';
import { openaiChatCompletionsTarget } from '../openai-chat-completions/target.ts';
import { compose, optional } from '@floway-dev/pipeline';
import { protocolOpSpaces } from '@floway-dev/upstream';

export const serializeOpenAIResponsesStreamItemsStage = createSerializeStreamItemsStage('openaiResponses');

const createOpenAIResponsesResolveCandidatesStage = (namePrefix?: string) =>
  createResolveCandidatesStage({
    ...(namePrefix !== undefined ? { name: `${namePrefix}:resolve-candidates` } : {}),
    kind: 'chat',
    supports: candidate => openaiResponsesTargetPicker.canServe(candidate.model.endpoints),
    missingModelError: openaiResponsesMissingModelError,
    unsupportedModelError: openaiResponsesUnsupportedModelError,
  });

const createOpenAIResponsesUnwrapAffinityStage = (namePrefix?: string) =>
  createUnwrapAffinityStage('openaiResponses', {
    ...(namePrefix !== undefined ? { name: `${namePrefix}:unwrap-affinity` } : {}),
    unwrap: (payload, scope) => unwrapOpenAIResponsesAffinity(payload, affinityCodecFor(scope.services)),
    routingUnavailableError: openaiResponsesRoutingUnavailableError,
  });

export const openaiResponsesRoutingStages = (namePrefix?: string) => [
  createOpenAIResponsesResolveCandidatesStage(namePrefix),
  createOpenAIResponsesUnwrapAffinityStage(namePrefix),
  applyChatTranslationDumpStage,
  runFailoverStage,
  stampOpenAIResponsesAffinityEgressStage,
] as const;

export const openaiResponsesGenerateRoutingStages = (namePrefix?: string) => [
  createOpenAIResponsesResolveCandidatesStage(namePrefix),
  createPrioritizeOpenAIResponsesLinkedCandidatesStage(namePrefix),
  createOpenAIResponsesUnwrapAffinityStage(namePrefix),
  applyChatTranslationDumpStage,
  runFailoverStage,
  stampOpenAIResponsesAffinityEgressStage,
] as const;

export const openaiResponsesDispatchTail = compose({
  name: 'gateway:openai-responses:dispatch',
  spaces: [
    gatewaySpace,
    protocolOpSpaces.openaiResponses,
    chatTranslationSpace,
  ],
  request: CHAT_OPENAI_RESPONSES_TARGET_REQUEST,
  response: {
    ...GATEWAY_CORE_RESPONSE,
    upstreamTranslation: optional,
    'openaiResponses.stateful.linkTarget': optional,
  },
  stages: [
    createProjectAffinityIngressStage('openaiResponses', {
      project: projectOpenAIResponsesAffinityIngress,
    }),
    shimOpenAIResponsesCompactStage,
    runOpenAIResponsesHostedToolsStage,
    routeOpenAIResponsesTargetStage.to({
      self: openaiResponsesTarget,
      anthropicMessages: anthropicMessagesTarget,
      geminiGenerateContent: geminiGenerateContentTarget,
      openaiChatCompletions: openaiChatCompletionsTarget,
    }),
  ],
});
