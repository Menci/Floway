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
  CHAT_ANTHROPIC_BODY_REQUEST,
  CHAT_BODY_RESPONSE,
  createEnforceStreamCompletenessStage,
  createProjectAffinityIngressStage,
  createUnwrapAffinityStage,
  isAnthropicMessagesFirstOutputToken,
  type ChatBodyDeps,
  type ChatBodyPipeline,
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
import { protocolOpSpaces } from '@floway-dev/upstream';

const createAnthropicMessagesBodyStages = (deps: ChatBodyDeps) => {
  const egress = compose({
    name: 'gateway:anthropic-messages:egress',
    spaces: [gatewaySpace, protocolOpSpaces.anthropicMessages],
    request: CHAT_ANTHROPIC_BODY_REQUEST,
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
      createDispatchUpstreamStage('anthropicMessages').to(
        buildUpstreamTargetsForOp(deps.plugins, 'anthropicMessages'),
      ),
    ],
  });

  return [
    answerClaudeCodeProbeStage,
    shimAnthropicMessagesWebSearchStage,
    shapeAnthropicMessagesBodyStage,
    routeAnthropicMessagesBodyStage.to({
      self: egress,
      openaiResponses: deps.peerBodies.openaiResponses,
      openaiChatCompletions: deps.peerBodies.openaiChatCompletions,
      geminiGenerateContent: deps.peerBodies.geminiGenerateContent,
    }),
  ] as const;
};

export const createAnthropicMessagesBody = (
  deps: ChatBodyDeps,
): ChatBodyPipeline<'anthropicMessages'> =>
  compose({
    name: 'gateway:anthropic-messages:body',
    spaces: [gatewaySpace, protocolOpSpaces.anthropicMessages],
    request: CHAT_ANTHROPIC_BODY_REQUEST,
    response: CHAT_BODY_RESPONSE,
    stages: createAnthropicMessagesBodyStages(deps),
  });

export type CreateAnthropicMessagesEntriesDeps = ChatBodyDeps;

export interface AnthropicMessagesEntries {
  readonly generate: CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices>;
  readonly countTokens: CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices>;
  readonly panicResponse: (error: unknown) => Response;
}

export const createAnthropicMessagesEntries = (
  deps: CreateAnthropicMessagesEntriesDeps,
): AnthropicMessagesEntries => ({
  generate: compile(compose({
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
      ...createAnthropicMessagesBodyStages(deps),
    ],
  })),
  countTokens: createAnthropicMessagesCountTokensEntry({ plugins: deps.plugins }),
  panicResponse: anthropicMessagesPanicResponse,
});
