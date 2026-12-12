import { geminiGenerateContentCountTokensPipeline } from './count-tokens/index.ts';
import {
  projectGeminiGenerateContentAffinityIngress,
  unwrapGeminiGenerateContentAffinity,
} from './lib/affinity.ts';
import {
  encodeGeminiSseFailure,
  formatGeminiEarlyError,
  GEMINI_SSE_KEEP_ALIVE_FRAME,
  geminiGenerateContentMissingModelError,
  geminiGenerateContentPanicResponse,
  geminiGenerateContentRoutingUnavailableError,
  geminiGenerateContentUnsupportedModelError,
} from './lib/encode-http.ts';
import { geminiGenerateContentGenerateTargetPicker } from './lib/shape.ts';
import { adaptGeminiGenerateContentTranslatedStage } from './stages/adapt-translated.ts';
import { encodeGeminiGenerateContentHttpStage } from './stages/encode-http.ts';
import { parseGeminiGenerateContentHttpStage } from './stages/parse-http.ts';
import { routeGeminiGenerateContentActionStage } from './stages/route-action.ts';
import { routeGeminiGenerateContentTargetStage } from './stages/route-target.ts';
import { stampGeminiGenerateContentAffinityEgressStage } from './stages/stamp-affinity-egress.ts';
import { geminiGenerateContentTarget } from './target.ts';
import {
  createEarlyStreamHttpStage,
  createResolveCandidatesStage,
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  runFailoverStage,
} from '../../common/index.ts';
import { anthropicMessagesTarget } from '../anthropic-messages/target.ts';
import {
  affinityCodecFor,
  applyChatTranslationDumpStage,
  chatTranslationSpace,
  createProjectAffinityIngressStage,
  createUnwrapAffinityStage,
} from '../common/index.ts';
import { openaiChatCompletionsTarget } from '../openai-chat-completions/target.ts';
import { openaiResponsesTarget } from '../openai-responses/target.ts';
import { compile, compose, required } from '@floway-dev/pipeline';
import { protocolOpSpaces } from '@floway-dev/upstream';

const geminiGenerateContentGeneratePipeline = compose({
  name: 'gateway:gemini-generate-content',
  spaces: [gatewaySpace, protocolOpSpaces.geminiGenerateContent, chatTranslationSpace],
  request: {
    'inbound.http.headers': required,
    'inbound.http.body': required,
    modelId: required,
    stream: required,
  },
  response: INBOUND_HTTP_RESPONSE,
  stages: [
    parseGeminiGenerateContentHttpStage,
    createEarlyStreamHttpStage({
      name: 'gateway:gemini-generate-content:early-stream',
      protocol: 'geminiGenerateContent',
      keepAliveFrame: () => GEMINI_SSE_KEEP_ALIVE_FRAME,
      formatErrorFrames: formatGeminiEarlyError,
      onPanic: (panic, producer) => [encodeGeminiSseFailure(panic, producer.services.dump)],
      panicLogMessage: 'Mid-stream panic while encoding Gemini GenerateContent SSE response',
    }),
    encodeGeminiGenerateContentHttpStage,
    createResolveCandidatesStage({
      kind: 'chat',
      supports: candidate => geminiGenerateContentGenerateTargetPicker.canServe(candidate.model.endpoints),
      missingModelError: geminiGenerateContentMissingModelError,
      unsupportedModelError: geminiGenerateContentUnsupportedModelError('generate'),
    }),
    createUnwrapAffinityStage('geminiGenerateContent', {
      unwrap: (payload, scope) => unwrapGeminiGenerateContentAffinity(payload, affinityCodecFor(scope.services)),
      routingUnavailableError: geminiGenerateContentRoutingUnavailableError,
    }),
    applyChatTranslationDumpStage,
    runFailoverStage,
    createProjectAffinityIngressStage('geminiGenerateContent', {
      project: projectGeminiGenerateContentAffinityIngress,
    }),
    stampGeminiGenerateContentAffinityEgressStage,
    adaptGeminiGenerateContentTranslatedStage,
    routeGeminiGenerateContentTargetStage.to({
      self: geminiGenerateContentTarget,
      openaiChatCompletions: openaiChatCompletionsTarget,
      anthropicMessages: anthropicMessagesTarget,
      openaiResponses: openaiResponsesTarget,
    }),
  ],
});

export const geminiGenerateContentEntry = {
  entry: compile(compose({
    name: 'gateway:gemini-generate-content:action',
    spaces: [gatewaySpace],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      routeGeminiGenerateContentActionStage.to({
        generate: geminiGenerateContentGeneratePipeline,
        countTokens: geminiGenerateContentCountTokensPipeline,
      }),
    ],
  })),
  panicResponse: geminiGenerateContentPanicResponse,
};
