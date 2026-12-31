import {
  applyTranslationDumpStage,
  createResolveCandidatesStage,
  GATEWAY_CORE_RESPONSE,
  gatewaySpace,
  runFailoverStage,
  type RoutePluginAnchors,
} from '../../common/index.ts';
import { anthropicMessagesTarget } from '../anthropic-messages/target.ts';
import {
  affinityCodecFor,
  CHAT_OPENAI_RESPONSES_TARGET_REQUEST,
  createProjectAffinityIngressStage,
  createSerializeStreamItemsStage,
  createUnwrapAffinityStage,
} from '../common/index.ts';
import { geminiGenerateContentTarget } from '../gemini-generate-content/target.ts';
import { openaiChatCompletionsTarget } from '../openai-chat-completions/target.ts';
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
import { remapOpenAIResponsesPersistentEffortStage } from './stages/remap-persistent-effort.ts';
import { routeOpenAIResponsesTargetStage } from './stages/route-target.ts';
import { runOpenAIResponsesHostedToolsStage } from './stages/run-hosted-tools/index.ts';
import { shimOpenAIResponsesCollaborationStage } from './stages/shim-collaboration.ts';
import { shimOpenAIResponsesCompactStage } from './stages/shim-compact.ts';
import { stampOpenAIResponsesAffinityEgressStage } from './stages/stamp-affinity-egress.ts';
import { openaiResponsesTarget } from './target.ts';
import { compose, optional } from '@floway-dev/pipeline';
import { protocolOpSpaces } from '@floway-dev/upstream';
import { modelSupportsTextOutput } from '@floway-dev/upstream-shared';

export const serializeOpenAIResponsesStreamItemsStage = createSerializeStreamItemsStage('openaiResponses');

export const openaiResponsesRoutingStages = (
  anchors: Pick<RoutePluginAnchors, 'afterRouting' | 'perAttempt'>,
  namePrefix?: string,
) => [
  createResolveCandidatesStage({
    ...(namePrefix !== undefined ? { name: `${namePrefix}:resolve-candidates` } : {}),
    kind: 'generation',
    supports: candidate => modelSupportsTextOutput(candidate.model) && openaiResponsesTargetPicker.canServe(candidate.model.endpoints),
    missingModelError: openaiResponsesMissingModelError,
    unsupportedModelError: openaiResponsesUnsupportedModelError('/responses'),
  }),
  createUnwrapAffinityStage('openaiResponses', {
    ...(namePrefix !== undefined ? { name: `${namePrefix}:unwrap-affinity` } : {}),
    unwrap: (payload, scope) => unwrapOpenAIResponsesAffinity(payload, affinityCodecFor(scope.services.auth)),
    routingUnavailableError: openaiResponsesRoutingUnavailableError,
  }),
  ...anchors.afterRouting,
  applyTranslationDumpStage,
  runFailoverStage,
  ...anchors.perAttempt,
  createProjectAffinityIngressStage('openaiResponses', {
    ...(namePrefix !== undefined ? { name: `${namePrefix}:project-affinity-ingress` } : {}),
    project: projectOpenAIResponsesAffinityIngress,
  }),
  stampOpenAIResponsesAffinityEgressStage,
] as const;

export const openaiResponsesDispatchTail = compose({
  name: 'gateway:openai-responses:dispatch',
  spaces: [gatewaySpace, protocolOpSpaces.openaiResponses],
  request: CHAT_OPENAI_RESPONSES_TARGET_REQUEST,
  response: { ...GATEWAY_CORE_RESPONSE, upstreamTranslation: optional },
  stages: [
    shimOpenAIResponsesCompactStage,
    runOpenAIResponsesHostedToolsStage,
    remapOpenAIResponsesPersistentEffortStage,
    shimOpenAIResponsesCollaborationStage,
    routeOpenAIResponsesTargetStage.to({
      self: openaiResponsesTarget,
      anthropicMessages: anthropicMessagesTarget,
      geminiGenerateContent: geminiGenerateContentTarget,
      openaiChatCompletions: openaiChatCompletionsTarget,
    }),
  ],
});
