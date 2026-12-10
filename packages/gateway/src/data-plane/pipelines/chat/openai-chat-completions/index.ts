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
  buildUpstreamTargetsForOp,
  createDispatchUpstreamStage,
  createRecordMeteringStage,
  createResolveCandidatesStage,
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  runFailoverStage,
  type GatewayServices,
  type InboundHttpRequest,
  type InboundHttpResponse,
} from '../../common/index.ts';
import {
  CHAT_BODY_REQUEST,
  CHAT_BODY_RESPONSE,
  createProjectAffinityIngressStage,
  createUnwrapAffinityStage,
  isOpenAIChatCompletionsFirstOutputToken,
  type ChatBodyDeps,
  type ChatBodyPipeline,
} from '../common/index.ts';
import {
  compile,
  compose,
  type CompiledPipeline,
} from '@floway-dev/pipeline';
import { isOpenAIChatCompletionsErrorEvent } from '@floway-dev/protocols/openai-chat-completions';
import { protocolOpSpaces } from '@floway-dev/upstream';

const createOpenAIChatCompletionsBodyStages = (deps: ChatBodyDeps) => {
  // OpenAI Chat Completions omits a separate stream-completeness stage because
  // `[DONE]` / `expectedChoices` validation lives inside
  // `decodeOpenAIChatCompletionsStream`.
  const egress = compose({
    name: 'gateway:openai-chat-completions:egress',
    spaces: [gatewaySpace, protocolOpSpaces.openaiChatCompletions],
    request: CHAT_BODY_REQUEST,
    response: CHAT_BODY_RESPONSE,
    stages: [
      createRecordMeteringStage('openaiChatCompletions', {
        operation: 'chat',
        isFirstOutputToken: isOpenAIChatCompletionsFirstOutputToken,
        isInBandError: isOpenAIChatCompletionsErrorEvent,
        usage: openaiChatCompletionsUsageOptions,
      }),
      normalizeOpenAIChatCompletionsUsageStage,
      shapeOpenAIChatCompletionsEgressStage,
      createDispatchUpstreamStage('openaiChatCompletions').to(
        buildUpstreamTargetsForOp(deps.plugins, 'openaiChatCompletions'),
      ),
    ],
  });

  return [
    shapeOpenAIChatCompletionsBodyStage,
    routeOpenAIChatCompletionsBodyStage.to({
      self: egress,
      anthropicMessages: deps.peerBodies.anthropicMessages,
      openaiResponses: deps.peerBodies.openaiResponses,
      geminiGenerateContent: deps.peerBodies.geminiGenerateContent,
    }),
  ] as const;
};

export const createOpenAIChatCompletionsBody = (
  deps: ChatBodyDeps,
): ChatBodyPipeline<'openaiChatCompletions'> =>
  compose({
    name: 'gateway:openai-chat-completions:body',
    spaces: [gatewaySpace, protocolOpSpaces.openaiChatCompletions],
    request: CHAT_BODY_REQUEST,
    response: CHAT_BODY_RESPONSE,
    stages: createOpenAIChatCompletionsBodyStages(deps),
  });

export type CreateOpenAIChatCompletionsEntriesDeps = ChatBodyDeps;

export interface OpenAIChatCompletionsEntries {
  readonly generate: CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices>;
  readonly panicResponse: (error: unknown) => Response;
}

export const createOpenAIChatCompletionsEntries = (
  deps: CreateOpenAIChatCompletionsEntriesDeps,
): OpenAIChatCompletionsEntries => ({
  generate: compile(compose({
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
      ...createOpenAIChatCompletionsBodyStages(deps),
    ],
  })),
  panicResponse: openaiChatCompletionsPanicResponse,
});
