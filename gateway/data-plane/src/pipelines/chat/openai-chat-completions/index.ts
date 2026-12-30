import {
  applyTranslationDumpStage,
  createInboundEarlyStreamStage,
  createReadHttpRequestStage,
  createResolveCandidatesStage,
  createStampResponseIdStage,
  defineHttpRoute,
  encodeHttpStage,
  GATEWAY_CORE_REQUEST,
  GATEWAY_CORE_RESPONSE,
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  runFailoverStage,
} from '../../common/index.ts';
import {
  operationErrorToOpenAIErrorEvent,
  renderOpenAIHostError,
} from '../../common/lib/openai-errors.ts';
import { anthropicMessagesTarget } from '../anthropic-messages/target.ts';
import {
  affinityCodecFor,
  createProjectAffinityIngressStage,
  createUnwrapAffinityStage,
} from '../common/index.ts';
import { geminiGenerateContentTarget } from '../gemini-generate-content/target.ts';
import { openaiResponsesDispatchTail } from '../openai-responses/dispatch.ts';
import { openaiResponsesTarget } from '../openai-responses/target.ts';
import {
  projectOpenAIChatCompletionsAffinityIngress,
  unwrapOpenAIChatCompletionsAffinity,
} from './lib/affinity.ts';
import {
  openaiChatCompletionsMissingModelError,
  openaiChatCompletionsRoutingUnavailableError,
  openaiChatCompletionsUnsupportedModelError,
} from './lib/errors.ts';
import { openaiChatCompletionsTargetPicker } from './lib/shape.ts';
import { collectOpenAIChatCompletionsStreamStage } from './stages/collect-stream.ts';
import { encodeOpenAIChatCompletionsResponseStage } from './stages/encode-protocol-response.ts';
import { parseOpenAIChatCompletionsHttpStage } from './stages/parse-http.ts';
import { routeOpenAIChatCompletionsTargetStage } from './stages/route-target.ts';
import { stampOpenAIChatCompletionsAffinityEgressStage } from './stages/stamp-affinity-egress.ts';
import { openaiChatCompletionsTarget } from './target.ts';
import { encodeHex } from '@floway-dev/json-shared';
import { compose, defineSpace } from '@floway-dev/pipeline';
import {
  isOpenAIChatCompletionsErrorEvent,
  OPENAI_CHAT_COMPLETIONS_PAYLOAD_SPILL_SCHEMA,
} from '@floway-dev/protocols/openai-chat-completions';
import { protocolOpSpaces } from '@floway-dev/upstream';
import { modelSupportsTextOutput } from '@floway-dev/upstream-shared';

// Protocol-private request metadata for `stream_options.include_usage`.
const openaiStreamUsageSpace = defineSpace<{ includeUsage: boolean }, Record<never, never>>();

const resolveOpenAIChatCompletionsCandidatesStage = createResolveCandidatesStage({
  kind: 'generation',
  supports: candidate => modelSupportsTextOutput(candidate.model) && openaiChatCompletionsTargetPicker.canServe(candidate.model.endpoints),
  missingModelError: openaiChatCompletionsMissingModelError,
  unsupportedModelError: openaiChatCompletionsUnsupportedModelError,
});

const routeOpenAIChatCompletionsTargets = routeOpenAIChatCompletionsTargetStage.to({
  self: openaiChatCompletionsTarget,
  webSearch: openaiResponsesDispatchTail,
  anthropicMessages: anthropicMessagesTarget,
  openaiResponses: openaiResponsesTarget,
  geminiGenerateContent: geminiGenerateContentTarget,
});

export const openaiChatCompletionsSubRequestPipeline = compose({
  name: 'gateway:openai-chat-completions:sub-request',
  spaces: [gatewaySpace, protocolOpSpaces.openaiChatCompletions],
  request: GATEWAY_CORE_REQUEST,
  response: GATEWAY_CORE_RESPONSE,
  stages: [
    resolveOpenAIChatCompletionsCandidatesStage,
    applyTranslationDumpStage,
    runFailoverStage,
    routeOpenAIChatCompletionsTargets,
  ],
});

export const openaiChatCompletionsRoute = defineHttpRoute(
  compose({
    name: 'gateway:openai-chat-completions',
    spaces: [
      gatewaySpace,
      protocolOpSpaces.openaiChatCompletions,
      openaiStreamUsageSpace,
    ],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      createReadHttpRequestStage(OPENAI_CHAT_COMPLETIONS_PAYLOAD_SPILL_SCHEMA),
      parseOpenAIChatCompletionsHttpStage,
      encodeHttpStage,
      encodeOpenAIChatCompletionsResponseStage,
      createInboundEarlyStreamStage('openaiChatCompletions', {
        toErrorEvent: operationErrorToOpenAIErrorEvent,
      }),
      collectOpenAIChatCompletionsStreamStage,
      createStampResponseIdStage('openaiChatCompletions', {
        generateId: () => `chatcmpl-${encodeHex(crypto.getRandomValues(new Uint8Array(16)))}`,
        stampEvent: (event, id) => (isOpenAIChatCompletionsErrorEvent(event) ? event : { ...event, id }),
      }),
      resolveOpenAIChatCompletionsCandidatesStage,
      createUnwrapAffinityStage('openaiChatCompletions', {
        unwrap: (payload, scope) => unwrapOpenAIChatCompletionsAffinity(payload, affinityCodecFor(scope.services.auth)),
        routingUnavailableError: openaiChatCompletionsRoutingUnavailableError,
      }),
      applyTranslationDumpStage,
      runFailoverStage,
      createProjectAffinityIngressStage('openaiChatCompletions', {
        project: projectOpenAIChatCompletionsAffinityIngress,
      }),
      stampOpenAIChatCompletionsAffinityEgressStage,
      routeOpenAIChatCompletionsTargets,
    ],
  }),
  renderOpenAIHostError,
);
