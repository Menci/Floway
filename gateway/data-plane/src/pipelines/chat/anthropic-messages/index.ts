import {
  applyTranslationDumpStage,
  createInboundEarlyStreamStage,
  createReadHttpRequestStage,
  createResolveCandidatesStage,
  createStampResponseIdStage,
  defineHttpRoute,
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  runFailoverStage,
} from '../../common/index.ts';
import {
  affinityCodecFor,
  createProjectAffinityIngressStage,
  createSerializeStreamItemsStage,
  createUnwrapAffinityStage,
} from '../common/index.ts';
import { geminiGenerateContentTarget } from '../gemini-generate-content/target.ts';
import { openaiChatCompletionsTarget } from '../openai-chat-completions/target.ts';
import { openaiResponsesTarget } from '../openai-responses/target.ts';
import {
  projectAnthropicMessagesAffinityIngress,
  unwrapAnthropicMessagesAffinity,
} from './lib/affinity.ts';
import {
  operationErrorToAnthropicMessagesErrorEvent,
  renderAnthropicMessagesHostError,
  anthropicMessagesMissingModelError,
  anthropicMessagesRoutingUnavailableError,
  anthropicMessagesUnsupportedModelError,
} from './lib/errors.ts';
import { anthropicMessagesGenerateTargetPicker } from './lib/shape.ts';
import { answerClaudeCodeProbeStage } from './stages/answer-claude-code-probe.ts';
import { collectAnthropicMessagesStreamStage } from './stages/collect-stream.ts';
import { encodeAnthropicMessagesResponseStage } from './stages/encode-protocol-response.ts';
import { parseAnthropicMessagesHttpStage } from './stages/parse-http.ts';
import { routeAnthropicMessagesTargetStage } from './stages/route-target.ts';
import { shimAnthropicMessagesSafeguardsStage } from './stages/shim-safeguards.ts';
import { shimAnthropicMessagesWebSearchStage } from './stages/shim-web-search.ts';
import { stampAnthropicMessagesAffinityEgressStage } from './stages/stamp-affinity-egress.ts';
import { stripAnthropicMessagesBillingAttributionStage } from './stages/strip-billing-attribution.ts';
import { anthropicMessagesTarget } from './target.ts';
import { compose } from '@floway-dev/pipeline';
import {
  ANTHROPIC_MESSAGES_PAYLOAD_SPILL_SCHEMA,
  generateAnthropicId,
} from '@floway-dev/protocols/anthropic-messages';
import { protocolOpSpaces } from '@floway-dev/upstream';
import { modelSupportsTextOutput } from '@floway-dev/upstream-shared';

export { anthropicMessagesCountTokensRoute } from './count-tokens/index.ts';

export const anthropicMessagesRoute = defineHttpRoute(
  anchors => compose({
    name: 'gateway:anthropic-messages',
    spaces: [gatewaySpace, protocolOpSpaces.anthropicMessages],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      ...anchors.beforeReadBody,
      createReadHttpRequestStage(ANTHROPIC_MESSAGES_PAYLOAD_SPILL_SCHEMA),
      parseAnthropicMessagesHttpStage,
      ...anchors.afterParse,
      encodeAnthropicMessagesResponseStage,
      createInboundEarlyStreamStage('anthropicMessages', {
        toErrorEvent: operationErrorToAnthropicMessagesErrorEvent,
      }),
      collectAnthropicMessagesStreamStage,
      createStampResponseIdStage('anthropicMessages', {
        generateId: () => generateAnthropicId('msg'),
        stampEvent: (event, id) => (
          event.type === 'message_start'
            ? { ...event, message: { ...event.message, id } }
            : event
        ),
      }),
      createSerializeStreamItemsStage('anthropicMessages'),
      createResolveCandidatesStage({
        kind: 'generation',
        supports: candidate => modelSupportsTextOutput(candidate.model) && anthropicMessagesGenerateTargetPicker.canServe(candidate.model.endpoints),
        missingModelError: anthropicMessagesMissingModelError,
        unsupportedModelError: anthropicMessagesUnsupportedModelError('/messages'),
      }),
      createUnwrapAffinityStage('anthropicMessages', {
        unwrap: (payload, scope) => unwrapAnthropicMessagesAffinity(payload, affinityCodecFor(scope.services.auth)),
        routingUnavailableError: anthropicMessagesRoutingUnavailableError,
      }),
      ...anchors.afterRouting,
      applyTranslationDumpStage,
      runFailoverStage,
      ...anchors.perAttempt,
      createProjectAffinityIngressStage('anthropicMessages', {
        project: projectAnthropicMessagesAffinityIngress,
      }),
      stampAnthropicMessagesAffinityEgressStage,
      answerClaudeCodeProbeStage,
      shimAnthropicMessagesSafeguardsStage,
      shimAnthropicMessagesWebSearchStage,
      stripAnthropicMessagesBillingAttributionStage,
      routeAnthropicMessagesTargetStage.to({
        self: anthropicMessagesTarget,
        openaiResponses: openaiResponsesTarget,
        openaiChatCompletions: openaiChatCompletionsTarget,
        geminiGenerateContent: geminiGenerateContentTarget,
      }),
    ],
  }),
  renderAnthropicMessagesHostError,
);
