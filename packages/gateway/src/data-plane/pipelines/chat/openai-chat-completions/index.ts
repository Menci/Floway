import {
  projectOpenAIChatCompletionsAffinityIngress,
  unwrapOpenAIChatCompletionsAffinity,
} from './lib/affinity.ts';
import {
  openaiChatCompletionsMissingModelError,
  openaiChatCompletionsRoutingUnavailableError,
  openaiChatCompletionsUnsupportedModelError,
} from './lib/encode-http.ts';
import { openaiChatCompletionsTargetPicker } from './lib/shape.ts';
import { encodeOpenAIChatCompletionsHttpStage } from './stages/encode-http.ts';
import { parseOpenAIChatCompletionsHttpStage } from './stages/parse-http.ts';
import { routeOpenAIChatCompletionsTargetStage } from './stages/route-target.ts';
import { stampOpenAIChatCompletionsAffinityEgressStage } from './stages/stamp-affinity-egress.ts';
import { openaiChatCompletionsTarget } from './target.ts';
import {
  COMMENT_KEEP_ALIVE,
  createEarlyStreamHttpStage,
  createResolveCandidatesStage,
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  runFailoverStage,
} from '../../common/index.ts';
import {
  encodeOpenAISseFailure,
  formatOpenAIJsonDataEarlyError,
  openaiPanicResponse,
} from '../../common/lib/openai-errors.ts';
import { anthropicMessagesTarget } from '../anthropic-messages/target.ts';
import {
  affinityCodecFor,
  applyChatTranslationDumpStage,
  chatTranslationSpace,
  createProjectAffinityIngressStage,
  createUnwrapAffinityStage,
} from '../common/index.ts';
import { geminiGenerateContentTarget } from '../gemini-generate-content/target.ts';
import { openaiResponsesTarget } from '../openai-responses/target.ts';
import { compile, compose, defineSpace } from '@floway-dev/pipeline';
import { protocolOpSpaces } from '@floway-dev/upstream';

// Protocol-private request metadata for `stream_options.include_usage`.
const openaiStreamUsageSpace = defineSpace<{ includeUsage: boolean }, Record<never, never>>();

export const openaiChatCompletionsEntry = {
  entry: compile(compose({
    name: 'gateway:openai-chat-completions',
    spaces: [
      gatewaySpace,
      protocolOpSpaces.openaiChatCompletions,
      chatTranslationSpace,
      openaiStreamUsageSpace,
    ],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      parseOpenAIChatCompletionsHttpStage,
      createEarlyStreamHttpStage({
        name: 'gateway:openai-chat-completions:early-stream',
        protocol: 'openaiChatCompletions',
        keepAliveFrame: () => COMMENT_KEEP_ALIVE,
        formatErrorFrames: formatOpenAIJsonDataEarlyError,
        onPanic: (panic, producer) => [encodeOpenAISseFailure(panic, producer.services.dump)],
        panicLogMessage: 'Mid-stream panic while encoding OpenAI Chat Completions SSE response',
      }),
      encodeOpenAIChatCompletionsHttpStage,
      createResolveCandidatesStage({
        kind: 'chat',
        supports: candidate => openaiChatCompletionsTargetPicker.canServe(candidate.model.endpoints),
        missingModelError: openaiChatCompletionsMissingModelError,
        unsupportedModelError: openaiChatCompletionsUnsupportedModelError,
      }),
      createUnwrapAffinityStage('openaiChatCompletions', {
        unwrap: (payload, scope) => unwrapOpenAIChatCompletionsAffinity(payload, affinityCodecFor(scope.services)),
        routingUnavailableError: openaiChatCompletionsRoutingUnavailableError,
      }),
      applyChatTranslationDumpStage,
      runFailoverStage,
      createProjectAffinityIngressStage('openaiChatCompletions', {
        project: projectOpenAIChatCompletionsAffinityIngress,
      }),
      stampOpenAIChatCompletionsAffinityEgressStage,
      routeOpenAIChatCompletionsTargetStage.to({
        self: openaiChatCompletionsTarget,
        anthropicMessages: anthropicMessagesTarget,
        openaiResponses: openaiResponsesTarget,
        geminiGenerateContent: geminiGenerateContentTarget,
      }),
    ],
  })),
  panicResponse: openaiPanicResponse,
};
