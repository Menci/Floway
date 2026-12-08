import { analyzeOpenAIChatCompletionsAffinity } from './lib/affinity.ts';
import {
  openaiChatCompletionsMissingModelError,
  openaiChatCompletionsPanicResponse,
  openaiChatCompletionsRoutingUnavailableError,
  openaiChatCompletionsUnsupportedModelError,
} from './lib/encode-http.ts';
import { openaiChatCompletionsTarget } from './lib/shape.ts';
import { openaiChatCompletionsUsageOptions } from './lib/usage.ts';
import { applyOpenAIChatCompletionsAffinityEgressStage } from './stages/apply-affinity-egress.ts';
import {
  createEncodeOpenAIChatCompletionsHttpStage,
  type EncodeOpenAIChatCompletionsHttpOptions,
} from './stages/encode-http.ts';
import { enterOpenAIChatCompletionsBodyStage } from './stages/enter-body.ts';
import { normalizeOpenAIChatCompletionsUsageStage } from './stages/normalize-usage.ts';
import { parseOpenAIChatCompletionsHttpStage } from './stages/parse-http.ts';
import { routeOpenAIChatCompletionsBodyStage } from './stages/route-body.ts';
import { shapeOpenAIChatCompletionsBodyStage } from './stages/shape-body.ts';
import { shapeOpenAIChatCompletionsEgressStage } from './stages/shape-egress.ts';
import {
  buildUpstreamTargetsForOp,
  createDispatchUpstreamStage,
  createEnterCoreStage,
  createRecordMeteringStage,
  createResolveCandidatesStage,
  createRunFailoverStage,
  GATEWAY_CORE_REQUEST,
  GATEWAY_CORE_RESPONSE,
  gatewayCoreSpaces,
  gatewayHttpSpaces,
  HTTP_PIPELINE_REQUEST,
  HTTP_PIPELINE_RESPONSE,
  type GatewayServices,
  type HttpPipelineRequest,
  type HttpPipelineResponse,
} from '../../common/index.ts';
import {
  CHAT_BODY_REQUEST,
  CHAT_BODY_RESPONSE,
  createResolveAffinityStage,
  isOpenAIChatCompletionsFirstOutputToken,
  type ChatBodyPipeline,
  type ChatPeerBodies,
} from '../common/index.ts';
import {
  compile,
  type CompiledPipeline,
} from '@floway-dev/pipeline';
import { isOpenAIChatCompletionsErrorEvent } from '@floway-dev/protocols/openai-chat-completions';
import type { UpstreamPlugin } from '@floway-dev/upstream';

export { openaiChatCompletionsPanicResponse } from './lib/encode-http.ts';
export { openaiChatCompletionsTarget } from './lib/shape.ts';
export type { OpenAIChatCompletionsDelivery } from '../../common/index.ts';

export interface CreateOpenAIChatCompletionsBodyDeps {
  readonly plugins: readonly UpstreamPlugin[];
  readonly peerBodies: ChatPeerBodies;
}

export const createOpenAIChatCompletionsBody = (
  deps: CreateOpenAIChatCompletionsBodyDeps,
): ChatBodyPipeline<'openaiChatCompletions'> => {
  // OpenAI Chat Completions omits a separate stream-completeness stage because
  // `[DONE]` / `expectedChoices` validation lives inside
  // `decodeOpenAIChatCompletionsStream`.
  const egress = gatewayCoreSpaces.openaiChatCompletions.compose('gateway:openai-chat-completions:egress', {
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
      createDispatchUpstreamStage('openaiChatCompletions', {
        billable: true,
      }).to(buildUpstreamTargetsForOp(deps.plugins, 'openaiChatCompletions')),
    ],
  });

  return gatewayCoreSpaces.openaiChatCompletions.compose('gateway:openai-chat-completions:body', {
    request: CHAT_BODY_REQUEST,
    response: CHAT_BODY_RESPONSE,
    stages: [
      shapeOpenAIChatCompletionsBodyStage,
      routeOpenAIChatCompletionsBodyStage.to({
        self: egress,
        anthropicMessages: deps.peerBodies.anthropicMessages,
        openaiResponses: deps.peerBodies.openaiResponses,
        geminiGenerateContent: deps.peerBodies.geminiGenerateContent,
      }),
    ],
  });
};

export interface CreateOpenAIChatCompletionsEntriesDeps extends CreateOpenAIChatCompletionsBodyDeps {
  readonly body?: ChatBodyPipeline<'openaiChatCompletions'>;
  readonly encodeOptions?: EncodeOpenAIChatCompletionsHttpOptions;
}

export interface OpenAIChatCompletionsEntries {
  readonly generate: CompiledPipeline<HttpPipelineRequest, HttpPipelineResponse, GatewayServices>;
  readonly panicResponse: (error: unknown) => Response;
}

export const createOpenAIChatCompletionsEntries = (
  deps: CreateOpenAIChatCompletionsEntriesDeps,
): OpenAIChatCompletionsEntries => {
  const body = deps.body ?? createOpenAIChatCompletionsBody(deps);

  const core = gatewayCoreSpaces.openaiChatCompletions.compose('gateway:openai-chat-completions:core', {
    request: GATEWAY_CORE_REQUEST,
    response: GATEWAY_CORE_RESPONSE,
    stages: [
      createResolveCandidatesStage('openaiChatCompletions', {
        kind: 'chat',
        supports: candidate => openaiChatCompletionsTarget.canServe(candidate.model.endpoints),
        missingModelError: openaiChatCompletionsMissingModelError,
        unsupportedModelError: openaiChatCompletionsUnsupportedModelError,
      }),
      createResolveAffinityStage('openaiChatCompletions', {
        analyze: (payload, scope) => analyzeOpenAIChatCompletionsAffinity(payload, scope.services.affinityCodec),
        pickTargetApi: openaiChatCompletionsTarget.pick,
        routingUnavailableError: openaiChatCompletionsRoutingUnavailableError,
      }),
      createRunFailoverStage('openaiChatCompletions', {
        source: 'attemptTargets',
      }),
      applyOpenAIChatCompletionsAffinityEgressStage,
      enterOpenAIChatCompletionsBodyStage.to({ body }),
    ],
  });

  const generatePipeline = gatewayHttpSpaces.openaiChatCompletions.compose('gateway:openai-chat-completions:http', {
    request: HTTP_PIPELINE_REQUEST,
    response: HTTP_PIPELINE_RESPONSE,
    stages: [
      parseOpenAIChatCompletionsHttpStage,
      createEncodeOpenAIChatCompletionsHttpStage(deps.encodeOptions),
      createEnterCoreStage('openaiChatCompletions').to({ core }),
    ],
  });

  return {
    generate: compile(generatePipeline),
    panicResponse: openaiChatCompletionsPanicResponse,
  };
};
