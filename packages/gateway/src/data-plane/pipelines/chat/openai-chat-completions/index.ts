import {
  projectOpenAIChatCompletionsAffinityIngress,
  unwrapOpenAIChatCompletionsAffinity,
} from './lib/affinity.ts';
import {
  openaiChatCompletionsMissingModelError,
  openaiChatCompletionsPanicResponse,
  openaiChatCompletionsRoutingUnavailableError,
  openaiChatCompletionsUnsupportedModelError,
} from './lib/encode-http.ts';
import { openaiChatCompletionsTarget } from './lib/shape.ts';
import { openaiChatCompletionsUsageOptions } from './lib/usage.ts';
import { encodeOpenAIChatCompletionsHttpStage } from './stages/encode-http.ts';
import { normalizeOpenAIChatCompletionsUsageStage } from './stages/normalize-usage.ts';
import { parseOpenAIChatCompletionsHttpStage } from './stages/parse-http.ts';
import { routeOpenAIChatCompletionsBodyStage } from './stages/route-body.ts';
import { shapeOpenAIChatCompletionsBodyStage } from './stages/shape-body.ts';
import { shapeOpenAIChatCompletionsEgressStage } from './stages/shape-egress.ts';
import { stampOpenAIChatCompletionsAffinityEgressStage } from './stages/stamp-affinity-egress.ts';
import {
  createDispatchUpstreamStage,
  createRecordMeteringStage,
  createResolveCandidatesStage,
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  runFailoverStage,
} from '../../common/index.ts';
import {
  CHAT_BODY_REQUEST,
  createProjectAffinityIngressStage,
  createUnwrapAffinityStage,
  isOpenAIChatCompletionsFirstOutputToken,
  type ChatBodyPipeline,
  type ChatPeerBodies,
} from '../common/index.ts';
import { compile, compose } from '@floway-dev/pipeline';
import { isOpenAIChatCompletionsErrorEvent } from '@floway-dev/protocols/openai-chat-completions';
import { OPERATION_RESPONSE, protocolOpSpaces } from '@floway-dev/upstream';

export const assembleOpenAIChatCompletions = (peerBodies: ChatPeerBodies) => {
  // OpenAI Chat Completions omits a separate stream-completeness stage because
  // `[DONE]` / `expectedChoices` validation lives inside
  // `decodeOpenAIChatCompletionsStream`.
  const egress = compose({
    name: 'gateway:openai-chat-completions:egress',
    spaces: [gatewaySpace, protocolOpSpaces.openaiChatCompletions],
    request: CHAT_BODY_REQUEST,
    response: OPERATION_RESPONSE,
    stages: [
      createRecordMeteringStage('openaiChatCompletions', {
        operation: 'chat',
        isFirstOutputToken: isOpenAIChatCompletionsFirstOutputToken,
        isInBandError: isOpenAIChatCompletionsErrorEvent,
        usage: openaiChatCompletionsUsageOptions,
      }),
      normalizeOpenAIChatCompletionsUsageStage,
      shapeOpenAIChatCompletionsEgressStage,
      createDispatchUpstreamStage('openaiChatCompletions'),
    ],
  });

  const bodyStages = [
    shapeOpenAIChatCompletionsBodyStage,
    routeOpenAIChatCompletionsBodyStage.to({
      self: egress,
      anthropicMessages: peerBodies.anthropicMessages,
      openaiResponses: peerBodies.openaiResponses,
      geminiGenerateContent: peerBodies.geminiGenerateContent,
    }),
  ] as const;

  const body: ChatBodyPipeline<'openaiChatCompletions'> = compose({
    name: 'gateway:openai-chat-completions:body',
    spaces: [gatewaySpace, protocolOpSpaces.openaiChatCompletions],
    request: CHAT_BODY_REQUEST,
    response: OPERATION_RESPONSE,
    stages: bodyStages,
  });

  const generate = compose({
    name: 'gateway:openai-chat-completions',
    spaces: [gatewaySpace, protocolOpSpaces.openaiChatCompletions],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      parseOpenAIChatCompletionsHttpStage,
      encodeOpenAIChatCompletionsHttpStage,
      createResolveCandidatesStage({
        kind: 'chat',
        supports: candidate => openaiChatCompletionsTarget.canServe(candidate.model.endpoints),
        missingModelError: openaiChatCompletionsMissingModelError,
        unsupportedModelError: openaiChatCompletionsUnsupportedModelError,
      }),
      createUnwrapAffinityStage('openaiChatCompletions', {
        unwrap: (payload, scope) => unwrapOpenAIChatCompletionsAffinity(payload, scope.services.affinityCodec),
        routingUnavailableError: openaiChatCompletionsRoutingUnavailableError,
      }),
      runFailoverStage,
      createProjectAffinityIngressStage('openaiChatCompletions', {
        project: projectOpenAIChatCompletionsAffinityIngress,
      }),
      stampOpenAIChatCompletionsAffinityEgressStage,
      ...bodyStages,
    ],
  });

  return {
    body,
    compileEntries: () => ({
      generate: compile(generate),
      panicResponse: openaiChatCompletionsPanicResponse,
    }),
  };
};
