import { createAnthropicMessagesCountTokensEntry } from './count-tokens/index.ts';
import { analyzeAnthropicMessagesAffinity } from './lib/affinity.ts';
import {
  anthropicMessagesMissingModelError,
  anthropicMessagesPanicResponse,
  anthropicMessagesRoutingUnavailableError,
  anthropicMessagesUnsupportedModelError,
} from './lib/encode-http.ts';
import { anthropicMessagesGenerateTarget } from './lib/shape.ts';
import {
  anthropicMessagesUsageOptions,
  createAnthropicMessagesStreamCompletenessTracker,
} from './lib/usage.ts';
import { answerClaudeCodeProbeStage } from './stages/answer-claude-code-probe.ts';
import { applyAnthropicMessagesAffinityEgressStage } from './stages/apply-affinity-egress.ts';
import {
  createEncodeAnthropicMessagesHttpStage,
  type EncodeAnthropicMessagesHttpOptions,
} from './stages/encode-http.ts';
import { enterAnthropicMessagesBodyStage } from './stages/enter-body.ts';
import { parseAnthropicMessagesHttpStage } from './stages/parse-http.ts';
import { routeAnthropicMessagesBodyStage } from './stages/route-body.ts';
import { shapeAnthropicMessagesBodyStage } from './stages/shape-body.ts';
import { shapeAnthropicMessagesEgressStage } from './stages/shape-egress.ts';
import { shimAnthropicMessagesWebSearchStage } from './stages/shim-web-search.ts';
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
  createEnforceStreamCompletenessStage,
  createResolveAffinityStage,
  isAnthropicMessagesFirstOutputToken,
  type ChatBodyPipeline,
  type ChatPeerBodies,
} from '../common/index.ts';
import {
  compile,
  type CompiledPipeline,
} from '@floway-dev/pipeline';
import {
  ANTHROPIC_MESSAGES_MISSING_TERMINAL_MESSAGE,
  isAnthropicMessagesErrorEvent,
} from '@floway-dev/protocols/anthropic-messages';
import type { UpstreamPlugin } from '@floway-dev/upstream';

export { anthropicMessagesCountTokensTarget, createAnthropicMessagesCountTokensEntry } from './count-tokens/index.ts';
export { anthropicMessagesPanicResponse } from './lib/encode-http.ts';
export { anthropicMessagesGenerateTarget } from './lib/shape.ts';
export type { AnthropicMessagesDelivery } from '../../common/index.ts';

export interface CreateAnthropicMessagesBodyDeps {
  readonly plugins: readonly UpstreamPlugin[];
  readonly peerBodies: ChatPeerBodies;
}

export const createAnthropicMessagesBody = (
  deps: CreateAnthropicMessagesBodyDeps,
): ChatBodyPipeline<'anthropicMessages'> => {
  const egress = gatewayCoreSpaces.anthropicMessages.compose('gateway:anthropic-messages:egress', {
    request: CHAT_BODY_REQUEST,
    response: CHAT_BODY_RESPONSE,
    stages: [
      createRecordMeteringStage('anthropicMessages', {
        operation: 'chat',
        isFirstOutputToken: isAnthropicMessagesFirstOutputToken,
        isInBandError: isAnthropicMessagesErrorEvent,
        usage: anthropicMessagesUsageOptions,
      }),
      shapeAnthropicMessagesEgressStage,
      createEnforceStreamCompletenessStage('anthropicMessages', {
        missingTerminalMessage: ANTHROPIC_MESSAGES_MISSING_TERMINAL_MESSAGE,
        createTracker: createAnthropicMessagesStreamCompletenessTracker,
      }),
      createDispatchUpstreamStage('anthropicMessages', {
        billable: true,
      }).to(buildUpstreamTargetsForOp(deps.plugins, 'anthropicMessages')),
    ],
  });

  return gatewayCoreSpaces.anthropicMessages.compose('gateway:anthropic-messages:body', {
    request: CHAT_BODY_REQUEST,
    response: CHAT_BODY_RESPONSE,
    stages: [
      answerClaudeCodeProbeStage,
      shimAnthropicMessagesWebSearchStage,
      shapeAnthropicMessagesBodyStage,
      routeAnthropicMessagesBodyStage.to({
        self: egress,
        openaiResponses: deps.peerBodies.openaiResponses,
        openaiChatCompletions: deps.peerBodies.openaiChatCompletions,
        geminiGenerateContent: deps.peerBodies.geminiGenerateContent,
      }),
    ],
  });
};

export interface CreateAnthropicMessagesEntriesDeps extends CreateAnthropicMessagesBodyDeps {
  readonly body?: ChatBodyPipeline<'anthropicMessages'>;
  readonly encodeOptions?: EncodeAnthropicMessagesHttpOptions;
}

export interface AnthropicMessagesEntries {
  readonly generate: CompiledPipeline<HttpPipelineRequest, HttpPipelineResponse, GatewayServices>;
  readonly countTokens: CompiledPipeline<HttpPipelineRequest, HttpPipelineResponse, GatewayServices>;
  readonly panicResponse: (error: unknown) => Response;
}

export const createAnthropicMessagesEntries = (
  deps: CreateAnthropicMessagesEntriesDeps,
): AnthropicMessagesEntries => {
  const body = deps.body ?? createAnthropicMessagesBody(deps);

  const core = gatewayCoreSpaces.anthropicMessages.compose('gateway:anthropic-messages:core', {
    request: GATEWAY_CORE_REQUEST,
    response: GATEWAY_CORE_RESPONSE,
    stages: [
      createResolveCandidatesStage('anthropicMessages', {
        kind: 'chat',
        supports: candidate => anthropicMessagesGenerateTarget.canServe(candidate.model.endpoints),
        missingModelError: anthropicMessagesMissingModelError,
        unsupportedModelError: anthropicMessagesUnsupportedModelError('/messages'),
      }),
      createResolveAffinityStage('anthropicMessages', {
        analyze: (payload, scope) => analyzeAnthropicMessagesAffinity(payload, scope.services.affinityCodec),
        pickTargetApi: anthropicMessagesGenerateTarget.pick,
        routingUnavailableError: anthropicMessagesRoutingUnavailableError,
      }),
      createRunFailoverStage('anthropicMessages', {
        source: 'attemptTargets',
      }),
      applyAnthropicMessagesAffinityEgressStage,
      enterAnthropicMessagesBodyStage.to({ body }),
    ],
  });

  const generatePipeline = gatewayHttpSpaces.anthropicMessages.compose('gateway:anthropic-messages:http', {
    request: HTTP_PIPELINE_REQUEST,
    response: HTTP_PIPELINE_RESPONSE,
    stages: [
      parseAnthropicMessagesHttpStage,
      createEncodeAnthropicMessagesHttpStage(deps.encodeOptions),
      createEnterCoreStage('anthropicMessages').to({ core }),
    ],
  });

  return {
    generate: compile(generatePipeline),
    countTokens: createAnthropicMessagesCountTokensEntry({ plugins: deps.plugins }),
    panicResponse: anthropicMessagesPanicResponse,
  };
};
