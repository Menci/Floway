import {
  projectOpenAIChatCompletionsAffinityIngress,
  unwrapOpenAIChatCompletionsAffinity,
} from './lib/affinity.ts';
import {
  openaiChatCompletionsMissingModelError,
  openaiChatCompletionsRoutingUnavailableError,
  openaiChatCompletionsUnsupportedModelError,
} from './lib/encode-http.ts';
import { openaiChatCompletionsTargetPicker } from './lib/shape.ts';
import { openaiChatCompletionsUsageOptions } from './lib/usage.ts';
import { encodeOpenAIChatCompletionsHttpStage } from './stages/encode-http.ts';
import { normalizeOpenAIChatCompletionsStreamStage } from './stages/normalize-stream.ts';
import { parseOpenAIChatCompletionsHttpStage } from './stages/parse-http.ts';
import { routeOpenAIChatCompletionsTargetStage } from './stages/route-target.ts';
import { shapeOpenAIChatCompletionsRequestStage } from './stages/shape-request.ts';
import { stampOpenAIChatCompletionsAffinityEgressStage } from './stages/stamp-affinity-egress.ts';
import {
  createDispatchUpstreamStage,
  createRecordMeteringStage,
  createResolveCandidatesStage,
  GATEWAY_CORE_RESPONSE,
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  openaiPanicResponse,
  openaiUnsupportedUpstreamError,
  runFailoverStage,
} from '../../common/index.ts';
import {
  affinityCodecFor,
  CHAT_TARGET_REQUEST,
  chatStreamSpace,
  createProjectAffinityIngressStage,
  createUnwrapAffinityStage,
  isOpenAIChatCompletionsFirstOutputToken,
  openaiStreamUsageSpace,
  type ChatTargetPipelines,
} from '../common/index.ts';
import { compile, compose } from '@floway-dev/pipeline';
import { isOpenAIChatCompletionsErrorEvent } from '@floway-dev/protocols/openai-chat-completions';
import { protocolOpSpaces } from '@floway-dev/upstream';

export const createOpenAIChatCompletionsTarget = () =>
  // OpenAI Chat Completions omits a separate stream-completeness stage because
  // `[DONE]` / `expectedChoices` validation lives inside
  // `decodeOpenAIChatCompletionsStream`.
  compose({
    name: 'gateway:openai-chat-completions:target',
    spaces: [gatewaySpace, protocolOpSpaces.openaiChatCompletions],
    request: CHAT_TARGET_REQUEST,
    response: GATEWAY_CORE_RESPONSE,
    stages: [
      createRecordMeteringStage('openaiChatCompletions', {
        operation: 'chat',
        isFirstOutputToken: isOpenAIChatCompletionsFirstOutputToken,
        isInBandError: isOpenAIChatCompletionsErrorEvent,
        usage: openaiChatCompletionsUsageOptions,
      }),
      shapeOpenAIChatCompletionsRequestStage,
      normalizeOpenAIChatCompletionsStreamStage,
      createDispatchUpstreamStage('openaiChatCompletions', {
        unsupportedUpstreamError: openaiUnsupportedUpstreamError('openaiChatCompletions'),
      }),
    ],
  });

export const buildOpenAIChatCompletionsEntry = (targets: ChatTargetPipelines) => ({
  entry: compile(compose({
    name: 'gateway:openai-chat-completions',
    spaces: [gatewaySpace, protocolOpSpaces.openaiChatCompletions, chatStreamSpace, openaiStreamUsageSpace],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      parseOpenAIChatCompletionsHttpStage,
      encodeOpenAIChatCompletionsHttpStage,
      createResolveCandidatesStage({
        kind: 'chat',
        supports: candidate => openaiChatCompletionsTargetPicker.canServe(candidate.model.endpoints),
        missingModelError: openaiChatCompletionsMissingModelError,
        unsupportedModelError: openaiChatCompletionsUnsupportedModelError,
      }),
      createUnwrapAffinityStage('openaiChatCompletions', {
        unwrap: (payload, scope) => unwrapOpenAIChatCompletionsAffinity(payload, affinityCodecFor(scope.services)),
        routingUnavailableError: openaiChatCompletionsRoutingUnavailableError,
      }),
      runFailoverStage,
      createProjectAffinityIngressStage('openaiChatCompletions', {
        project: projectOpenAIChatCompletionsAffinityIngress,
      }),
      stampOpenAIChatCompletionsAffinityEgressStage,
      routeOpenAIChatCompletionsTargetStage.to({
        self: targets.openaiChatCompletions,
        anthropicMessages: targets.anthropicMessages,
        openaiResponses: targets.openaiResponses,
        geminiGenerateContent: targets.geminiGenerateContent,
      }),
    ],
  })),
  panicResponse: openaiPanicResponse,
});
