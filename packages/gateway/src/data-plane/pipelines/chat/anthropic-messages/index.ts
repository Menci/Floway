import { createAnthropicMessagesCountTokensEntry } from './count-tokens/index.ts';
import {
  projectAnthropicMessagesAffinityIngress,
  unwrapAnthropicMessagesAffinity,
} from './lib/affinity.ts';
import {
  anthropicMessagesGatewayError,
  anthropicMessagesMissingModelError,
  anthropicMessagesPanicResponse,
  anthropicMessagesRoutingUnavailableError,
  anthropicMessagesUnsupportedModelError,
} from './lib/encode-http.ts';
import { anthropicMessagesGenerateTargetPicker } from './lib/shape.ts';
import {
  anthropicMessagesUsageOptions,
  createAnthropicMessagesStreamCompletenessTracker,
} from './lib/usage.ts';
import { answerClaudeCodeProbeStage } from './stages/answer-claude-code-probe.ts';
import { encodeAnthropicMessagesHttpStage } from './stages/encode-http.ts';
import { parseAnthropicMessagesHttpStage } from './stages/parse-http.ts';
import { routeAnthropicMessagesTargetStage } from './stages/route-target.ts';
import { shapeAnthropicMessagesRequestStage } from './stages/shape-request.ts';
import { shimAnthropicMessagesWebSearchStage } from './stages/shim-web-search.ts';
import { stampAnthropicMessagesAffinityEgressStage } from './stages/stamp-affinity-egress.ts';
import { stripAnthropicMessagesBillingAttributionStage } from './stages/strip-billing-attribution.ts';
import {
  createDispatchUpstreamStage,
  createRecordMeteringStage,
  createResolveCandidatesStage,
  GATEWAY_CORE_RESPONSE,
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  runFailoverStage,
} from '../../common/index.ts';
import {
  affinityCodecFor,
  CHAT_ANTHROPIC_TARGET_REQUEST,
  chatStreamSpace,
  createEnforceStreamCompletenessStage,
  createProjectAffinityIngressStage,
  createSerializeStreamItemsStage,
  createUnwrapAffinityStage,
  isAnthropicMessagesFirstOutputToken,
  serializeAnthropicMessagesStream,
  type ChatCountTokensTargetPipelines,
  type ChatTargetPipelines,
} from '../common/index.ts';
import { compile, compose } from '@floway-dev/pipeline';
import {
  ANTHROPIC_MESSAGES_MISSING_TERMINAL_MESSAGE,
  isAnthropicMessagesErrorEvent,
} from '@floway-dev/protocols/anthropic-messages';
import { protocolOpSpaces } from '@floway-dev/upstream';

export { createAnthropicMessagesCountTokensTarget } from './count-tokens/index.ts';

export const createAnthropicMessagesTarget = () =>
  compose({
    name: 'gateway:anthropic-messages:target',
    spaces: [gatewaySpace, protocolOpSpaces.anthropicMessages],
    request: CHAT_ANTHROPIC_TARGET_REQUEST,
    response: GATEWAY_CORE_RESPONSE,
    stages: [
      createRecordMeteringStage('anthropicMessages', {
        operation: 'chat',
        isFirstOutputToken: isAnthropicMessagesFirstOutputToken,
        isInBandError: isAnthropicMessagesErrorEvent,
        usage: anthropicMessagesUsageOptions,
      }),
      shapeAnthropicMessagesRequestStage,
      createEnforceStreamCompletenessStage('anthropicMessages', {
        missingTerminalMessage: ANTHROPIC_MESSAGES_MISSING_TERMINAL_MESSAGE,
        createTracker: createAnthropicMessagesStreamCompletenessTracker,
      }),
      createDispatchUpstreamStage('anthropicMessages', {
        unsupportedUpstreamError: upstreamKind =>
          anthropicMessagesGatewayError(
            400,
            'invalid_request_error',
            `Upstream kind '${upstreamKind}' does not support operation 'anthropicMessages'.`,
          ),
      }),
    ],
  });

export const buildAnthropicMessagesEntries = (
  targets: ChatTargetPipelines,
  countTokensTargets: ChatCountTokensTargetPipelines,
) => ({
  generate: {
    entry: compile(compose({
      name: 'gateway:anthropic-messages',
      spaces: [gatewaySpace, protocolOpSpaces.anthropicMessages, chatStreamSpace],
      request: INBOUND_HTTP_REQUEST,
      response: INBOUND_HTTP_RESPONSE,
      stages: [
        parseAnthropicMessagesHttpStage,
        encodeAnthropicMessagesHttpStage,
        createResolveCandidatesStage({
          kind: 'chat',
          supports: candidate => anthropicMessagesGenerateTargetPicker.canServe(candidate.model.endpoints),
          missingModelError: anthropicMessagesMissingModelError,
          unsupportedModelError: anthropicMessagesUnsupportedModelError('/messages'),
        }),
        createUnwrapAffinityStage('anthropicMessages', {
          unwrap: (payload, scope) => unwrapAnthropicMessagesAffinity(payload, affinityCodecFor(scope.services)),
          routingUnavailableError: anthropicMessagesRoutingUnavailableError,
        }),
        runFailoverStage,
        createProjectAffinityIngressStage('anthropicMessages', {
          project: projectAnthropicMessagesAffinityIngress,
        }),
        stampAnthropicMessagesAffinityEgressStage,
        createSerializeStreamItemsStage('anthropicMessages', serializeAnthropicMessagesStream),
        answerClaudeCodeProbeStage,
        shimAnthropicMessagesWebSearchStage,
        stripAnthropicMessagesBillingAttributionStage,
        routeAnthropicMessagesTargetStage.to({
          self: targets.anthropicMessages,
          openaiResponses: targets.openaiResponses,
          openaiChatCompletions: targets.openaiChatCompletions,
          geminiGenerateContent: targets.geminiGenerateContent,
        }),
      ],
    })),
    panicResponse: anthropicMessagesPanicResponse,
  },
  countTokens: {
    entry: createAnthropicMessagesCountTokensEntry(countTokensTargets),
    panicResponse: anthropicMessagesPanicResponse,
  },
});
