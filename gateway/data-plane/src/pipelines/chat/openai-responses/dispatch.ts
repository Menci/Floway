import {
  projectOpenAIResponsesAffinityIngress,
  unwrapOpenAIResponsesAffinity,
} from './lib/affinity.ts';
import {
  openaiResponsesMissingModelError,
  openaiResponsesRoutingUnavailableError,
  openaiResponsesUnsupportedModelError,
} from './lib/encode-http.ts';
import { openaiResponsesTargetPicker } from './lib/shape.ts';
import { routeOpenAIResponsesTargetStage } from './stages/route-target.ts';
import {
  createRunOpenAIResponsesHostedToolsStage,
  type HostedToolSubRequestEntries,
} from './stages/run-hosted-tools/index.ts';
import { shimOpenAIResponsesAgentMessageStage } from './stages/shim-agent-message.ts';
import { shimOpenAIResponsesCompactTriggerStage } from './stages/shim-compact-trigger.ts';
import { shimOpenAIResponsesStandaloneToolOutputStage } from './stages/shim-standalone-tool-output.ts';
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
  CHAT_TARGET_REQUEST,
  chatTranslationSpace,
  createProjectAffinityIngressStage,
  createSerializeStreamItemsStage,
  createUnwrapAffinityStage,
} from '../common/index.ts';
import { geminiGenerateContentTarget } from '../gemini-generate-content/target.ts';
import { openaiChatCompletionsTarget } from '../openai-chat-completions/target.ts';
import { compose, optional } from '@floway-dev/pipeline';
import { protocolOpSpaces } from '@floway-dev/upstream';

const serializeStreamItemsStage = createSerializeStreamItemsStage('openaiResponses');

export const openaiResponsesRoutingStages = (namePrefix?: string) => [
  createResolveCandidatesStage({
    ...(namePrefix !== undefined ? { name: `${namePrefix}:resolve-candidates` } : {}),
    kind: 'chat',
    supports: candidate => openaiResponsesTargetPicker.canServe(candidate.model.endpoints),
    missingModelError: openaiResponsesMissingModelError,
    unsupportedModelError: openaiResponsesUnsupportedModelError,
  }),
  createUnwrapAffinityStage('openaiResponses', {
    ...(namePrefix !== undefined ? { name: `${namePrefix}:unwrap-affinity` } : {}),
    unwrap: (payload, scope) => unwrapOpenAIResponsesAffinity(payload, affinityCodecFor(scope.services)),
    routingUnavailableError: openaiResponsesRoutingUnavailableError,
  }),
  applyChatTranslationDumpStage,
  runFailoverStage,
  createProjectAffinityIngressStage('openaiResponses', {
    ...(namePrefix !== undefined ? { name: `${namePrefix}:project-affinity-ingress` } : {}),
    project: projectOpenAIResponsesAffinityIngress,
  }),
  stampOpenAIResponsesAffinityEgressStage,
  serializeStreamItemsStage,
] as const;

export const createOpenAIResponsesDispatchTail = (subRequests: HostedToolSubRequestEntries) => compose({
  name: 'gateway:openai-responses:dispatch',
  spaces: [gatewaySpace, protocolOpSpaces.openaiResponses, chatTranslationSpace],
  request: CHAT_TARGET_REQUEST,
  response: { ...GATEWAY_CORE_RESPONSE, upstreamTranslation: optional },
  stages: [
    shimOpenAIResponsesAgentMessageStage,
    shimOpenAIResponsesStandaloneToolOutputStage,
    shimOpenAIResponsesCompactTriggerStage,
    createRunOpenAIResponsesHostedToolsStage(subRequests),
    routeOpenAIResponsesTargetStage.to({
      self: openaiResponsesTarget,
      anthropicMessages: anthropicMessagesTarget,
      geminiGenerateContent: geminiGenerateContentTarget,
      openaiChatCompletions: openaiChatCompletionsTarget,
    }),
  ],
});
