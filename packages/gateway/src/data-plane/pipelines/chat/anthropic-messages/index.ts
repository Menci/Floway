import {
  projectAnthropicMessagesAffinityIngress,
  unwrapAnthropicMessagesAffinity,
} from './lib/affinity.ts';
import {
  ANTHROPIC_SSE_KEEP_ALIVE_FRAME,
  anthropicMessagesMissingModelError,
  anthropicMessagesPanicResponse,
  anthropicMessagesRoutingUnavailableError,
  anthropicMessagesUnsupportedModelError,
  encodeAnthropicSseFailure,
  formatAnthropicEarlyError,
} from './lib/encode-http.ts';
import { anthropicMessagesGenerateTargetPicker } from './lib/shape.ts';
import { answerClaudeCodeProbeStage } from './stages/answer-claude-code-probe.ts';
import { encodeAnthropicMessagesHttpStage } from './stages/encode-http.ts';
import { parseAnthropicMessagesHttpStage } from './stages/parse-http.ts';
import { routeAnthropicMessagesTargetStage } from './stages/route-target.ts';
import { shimAnthropicMessagesWebSearchStage } from './stages/shim-web-search.ts';
import { stampAnthropicMessagesAffinityEgressStage } from './stages/stamp-affinity-egress.ts';
import { stripAnthropicMessagesBillingAttributionStage } from './stages/strip-billing-attribution.ts';
import { anthropicMessagesTarget } from './target.ts';
import {
  createEarlyStreamHttpStage,
  createResolveCandidatesStage,
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  runFailoverStage,
} from '../../common/index.ts';
import {
  affinityCodecFor,
  applyChatTranslationDumpStage,
  chatTranslationSpace,
  createProjectAffinityIngressStage,
  createSerializeStreamItemsStage,
  createUnwrapAffinityStage,
} from '../common/index.ts';
import { geminiGenerateContentTarget } from '../gemini-generate-content/target.ts';
import { openaiChatCompletionsTarget } from '../openai-chat-completions/target.ts';
import { openaiResponsesTarget } from '../openai-responses/target.ts';
import { compile, compose } from '@floway-dev/pipeline';
import { protocolOpSpaces } from '@floway-dev/upstream';

export { anthropicMessagesCountTokensEntry } from './count-tokens/index.ts';

export const anthropicMessagesEntry = {
  entry: compile(compose({
    name: 'gateway:anthropic-messages',
    spaces: [gatewaySpace, protocolOpSpaces.anthropicMessages, chatTranslationSpace],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      parseAnthropicMessagesHttpStage,
      createEarlyStreamHttpStage({
        name: 'gateway:anthropic-messages:early-stream',
        protocol: 'anthropicMessages',
        keepAliveFrame: () => ANTHROPIC_SSE_KEEP_ALIVE_FRAME,
        formatErrorFrames: formatAnthropicEarlyError,
        onPanic: (panic, producer) => [encodeAnthropicSseFailure(panic, producer.services.dump)],
        panicLogMessage: 'Mid-stream panic while encoding Anthropic Messages SSE response',
      }),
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
      applyChatTranslationDumpStage,
      runFailoverStage,
      createProjectAffinityIngressStage('anthropicMessages', {
        project: projectAnthropicMessagesAffinityIngress,
      }),
      stampAnthropicMessagesAffinityEgressStage,
      createSerializeStreamItemsStage('anthropicMessages'),
      answerClaudeCodeProbeStage,
      shimAnthropicMessagesWebSearchStage,
      stripAnthropicMessagesBillingAttributionStage,
      routeAnthropicMessagesTargetStage.to({
        self: anthropicMessagesTarget,
        openaiResponses: openaiResponsesTarget,
        openaiChatCompletions: openaiChatCompletionsTarget,
        geminiGenerateContent: geminiGenerateContentTarget,
      }),
    ],
  })),
  panicResponse: anthropicMessagesPanicResponse,
};
