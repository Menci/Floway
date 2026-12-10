import { createAnthropicMessagesCountTokensEntry } from './count-tokens/index.ts';
import {
  projectAnthropicMessagesAffinityIngress,
  unwrapAnthropicMessagesAffinity,
} from './lib/affinity.ts';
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
import { encodeAnthropicMessagesHttpStage } from './stages/encode-http.ts';
import { parseAnthropicMessagesHttpStage } from './stages/parse-http.ts';
import { routeAnthropicMessagesBodyStage } from './stages/route-body.ts';
import { shapeAnthropicMessagesBodyStage } from './stages/shape-body.ts';
import { shapeAnthropicMessagesEgressStage } from './stages/shape-egress.ts';
import { shimAnthropicMessagesWebSearchStage } from './stages/shim-web-search.ts';
import { stampAnthropicMessagesAffinityEgressStage } from './stages/stamp-affinity-egress.ts';
import {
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
  CHAT_ANTHROPIC_BODY_REQUEST,
  createEnforceStreamCompletenessStage,
  createProjectAffinityIngressStage,
  createUnwrapAffinityStage,
  isAnthropicMessagesFirstOutputToken,
  type ChatBodyPipeline,
  type ChatPeerBodies,
} from '../common/index.ts';
import {
  compile,
  compose,
  type CompiledPipeline,
} from '@floway-dev/pipeline';
import {
  ANTHROPIC_MESSAGES_MISSING_TERMINAL_MESSAGE,
  isAnthropicMessagesErrorEvent,
} from '@floway-dev/protocols/anthropic-messages';
import { OPERATION_RESPONSE, protocolOpSpaces } from '@floway-dev/upstream';

const createAnthropicMessagesBodyStages = (peerBodies: ChatPeerBodies) => {
  const egress = compose({
    name: 'gateway:anthropic-messages:egress',
    spaces: [gatewaySpace, protocolOpSpaces.anthropicMessages],
    request: CHAT_ANTHROPIC_BODY_REQUEST,
    response: OPERATION_RESPONSE,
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
      createDispatchUpstreamStage('anthropicMessages'),
    ],
  });

  return [
    answerClaudeCodeProbeStage,
    shimAnthropicMessagesWebSearchStage,
    shapeAnthropicMessagesBodyStage,
    routeAnthropicMessagesBodyStage.to({
      self: egress,
      openaiResponses: peerBodies.openaiResponses,
      openaiChatCompletions: peerBodies.openaiChatCompletions,
      geminiGenerateContent: peerBodies.geminiGenerateContent,
    }),
  ] as const;
};

export interface AnthropicMessagesEntries {
  readonly generate: CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices>;
  readonly countTokens: CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices>;
  readonly panicResponse: (error: unknown) => InboundHttpResponse;
}

export const assembleAnthropicMessages = (peerBodies: ChatPeerBodies): {
  readonly body: ChatBodyPipeline<'anthropicMessages'>;
  readonly compileEntries: () => AnthropicMessagesEntries;
} => {
  const bodyStages = createAnthropicMessagesBodyStages(peerBodies);

  const body: ChatBodyPipeline<'anthropicMessages'> = compose({
    name: 'gateway:anthropic-messages:body',
    spaces: [gatewaySpace, protocolOpSpaces.anthropicMessages],
    request: CHAT_ANTHROPIC_BODY_REQUEST,
    response: OPERATION_RESPONSE,
    stages: bodyStages,
  });

  const generate = compose({
    name: 'gateway:anthropic-messages',
    spaces: [gatewaySpace, protocolOpSpaces.anthropicMessages],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      parseAnthropicMessagesHttpStage,
      encodeAnthropicMessagesHttpStage,
      createResolveCandidatesStage({
        kind: 'chat',
        supports: candidate => anthropicMessagesGenerateTarget.canServe(candidate.model.endpoints),
        missingModelError: anthropicMessagesMissingModelError,
        unsupportedModelError: anthropicMessagesUnsupportedModelError('/messages'),
      }),
      createUnwrapAffinityStage('anthropicMessages', {
        unwrap: (payload, scope) => unwrapAnthropicMessagesAffinity(payload, scope.services.affinityCodec),
        routingUnavailableError: anthropicMessagesRoutingUnavailableError,
      }),
      runFailoverStage,
      createProjectAffinityIngressStage('anthropicMessages', {
        project: projectAnthropicMessagesAffinityIngress,
      }),
      stampAnthropicMessagesAffinityEgressStage,
      ...bodyStages,
    ],
  });

  return {
    body,
    compileEntries: () => ({
      generate: compile(generate),
      countTokens: createAnthropicMessagesCountTokensEntry(),
      panicResponse: anthropicMessagesPanicResponse,
    }),
  };
};
