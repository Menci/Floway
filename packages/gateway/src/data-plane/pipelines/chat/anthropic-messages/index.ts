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
import { routeAnthropicMessagesTargetStage } from './stages/route-target.ts';
import { shapeAnthropicMessagesEgressStage } from './stages/shape-egress.ts';
import { shimAnthropicMessagesWebSearchStage } from './stages/shim-web-search.ts';
import { stampAnthropicMessagesAffinityEgressStage } from './stages/stamp-affinity-egress.ts';
import { stripAnthropicMessagesBillingAttributionStage } from './stages/strip-billing-attribution.ts';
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
  CHAT_ANTHROPIC_EGRESS_REQUEST,
  createEnforceStreamCompletenessStage,
  createProjectAffinityIngressStage,
  createUnwrapAffinityStage,
  isAnthropicMessagesFirstOutputToken,
  type ChatCountTokensEgressPipelines,
  type ChatEgressPipelines,
} from '../common/index.ts';
import { compile, compose } from '@floway-dev/pipeline';
import {
  ANTHROPIC_MESSAGES_MISSING_TERMINAL_MESSAGE,
  isAnthropicMessagesErrorEvent,
} from '@floway-dev/protocols/anthropic-messages';
import { OPERATION_RESPONSE, protocolOpSpaces } from '@floway-dev/upstream';

export { createAnthropicMessagesCountTokensEgress } from './count-tokens/index.ts';

export const createAnthropicMessagesEgress = () =>
  compose({
    name: 'gateway:anthropic-messages:egress',
    spaces: [gatewaySpace, protocolOpSpaces.anthropicMessages],
    request: CHAT_ANTHROPIC_EGRESS_REQUEST,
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

export const buildAnthropicMessagesEntries = (
  egresses: ChatEgressPipelines,
  countTokensEgresses: ChatCountTokensEgressPipelines,
) => ({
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
      answerClaudeCodeProbeStage,
      shimAnthropicMessagesWebSearchStage,
      stripAnthropicMessagesBillingAttributionStage,
      routeAnthropicMessagesTargetStage.to({
        self: egresses.anthropicMessages,
        openaiResponses: egresses.openaiResponses,
        openaiChatCompletions: egresses.openaiChatCompletions,
        geminiGenerateContent: egresses.geminiGenerateContent,
      }),
    ],
  })),
  countTokens: createAnthropicMessagesCountTokensEntry(countTokensEgresses),
  panicResponse: anthropicMessagesPanicResponse,
});
