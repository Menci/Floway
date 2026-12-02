import { createOpenAIResponsesEgressPipeline } from './egress.ts';
import { collaborationShimStage } from './stages/collaboration-shim.ts';
import { compactTriggerStage } from './stages/compact-trigger.ts';
import { createOpenAIResponsesHostedToolsStage } from './stages/hosted-tools.ts';
import { routeOpenAIResponsesTargetStage } from './stages/route-target.ts';
import { shapeOpenAIResponsesBodyRequestStage } from './stages/shape-body-request.ts';
import type { ModelCandidate } from '../../../models/resolution.ts';
import type {
  ChatTargetApi,
  GatewayAuth,
  GatewaySubRequestEntries,
  SelectedCandidate,
  UsageEntry,
} from '../../common/facts.ts';
import { SidecarDomain } from '../../common/lib/sidecar-codec.ts';
import {
  chatOperationFacts,
  type ChatBodyPipeline,
  type ChatBodyTargets,
} from '../common/facts.ts';
import { openaiResponsesInputProtocolError } from '../common/lib/protocol-errors.ts';
import { createPairwiseTranslateStage } from '../common/stages/translate.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required, type Deferred } from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import {
  routeOpenAIResponsesViaAnthropicMessages,
  routeOpenAIResponsesViaGeminiGenerateContent,
  routeOpenAIResponsesViaOpenAIChatCompletions,
} from '@floway-dev/translate';
import type { UpstreamKind, UpstreamOutcome, UpstreamPlugin } from '@floway-dev/upstream';

export interface CreateOpenAIResponsesBodyPipelineOptions {
  readonly plugins: Readonly<Partial<Record<UpstreamKind, UpstreamPlugin>>>;
  readonly targets: Pick<ChatBodyTargets, 'openaiChatCompletions' | 'anthropicMessages' | 'geminiGenerateContent'>;
  readonly subRequests: GatewaySubRequestEntries;
  readonly maxBufferBytes?: number;
}

const translateEntrySlots = () => ({
  'http.headers': required<HttpHeaders>(),
  auth: required<GatewayAuth>(),
  requestedModel: required<string>(),
  candidate: required<ModelCandidate>(),
  payload: required<CanonicalOpenAIResponsesPayload>(),
});

const translateExitSlots = () => ({
  http: required<HttpResponseFact | null>(),
  outcome: required<UpstreamOutcome<'openaiResponses'>>(),
  selectedCandidate: optional<SelectedCandidate>(),
  usage: optional<Deferred<readonly UsageEntry[]>>(),
});

export const createOpenAIResponsesBodyPipeline = (
  options: CreateOpenAIResponsesBodyPipelineOptions,
): ChatBodyPipeline<'openaiResponses'> => {
  const egress = createOpenAIResponsesEgressPipeline(options.plugins);

  const viaOpenAIChatCompletions = chatOperationFacts<'openaiResponses'>().compose(
    'openai-responses:translate:openai-chat-completions',
    {
      entry: translateEntrySlots(),
      exit: translateExitSlots(),
      stages: [],
      ending: createPairwiseTranslateStage({
        sourceOp: 'openaiResponses',
        targetOp: 'openaiChatCompletions',
        targetApi: 'openaiChatCompletions',
        translate: async (payload, _candidate, scope) => {
          const sidecarCodec = scope.services.sidecarCodec.codecFor(SidecarDomain.TranslatedAssistantTurn);
          return await routeOpenAIResponsesViaOpenAIChatCompletions(payload, { sidecarCodec });
        },
        onInputError: openaiResponsesInputProtocolError,
      }),
      targets: { target: options.targets.openaiChatCompletions },
    },
  );

  const viaAnthropicMessages = chatOperationFacts<'openaiResponses'>().compose(
    'openai-responses:translate:anthropic-messages',
    {
      entry: translateEntrySlots(),
      exit: translateExitSlots(),
      stages: [],
      ending: createPairwiseTranslateStage({
        sourceOp: 'openaiResponses',
        targetOp: 'anthropicMessages',
        targetApi: 'anthropicMessages',
        translate: async (payload, candidate, scope) => {
          const sidecarCodec = scope.services.sidecarCodec.codecFor(SidecarDomain.TranslatedAssistantTurn);
          const trip = await routeOpenAIResponsesViaAnthropicMessages(payload, {
            sidecarCodec,
            fallbackMaxOutputTokens: candidate.model.limits.max_output_tokens,
          });
          if (trip.type === 'input-error') return trip;
          return {
            ...trip,
            target: {
              body: trip.target as AnthropicMessagesPayload,
              anthropicBeta: [],
            },
          };
        },
        onInputError: openaiResponsesInputProtocolError,
      }),
      targets: { target: options.targets.anthropicMessages },
    },
  );

  const viaGeminiGenerateContent = chatOperationFacts<'openaiResponses'>().compose(
    'openai-responses:translate:gemini-generate-content',
    {
      entry: translateEntrySlots(),
      exit: translateExitSlots(),
      stages: [],
      ending: createPairwiseTranslateStage({
        sourceOp: 'openaiResponses',
        targetOp: 'geminiGenerateContent',
        targetApi: 'geminiGenerateContent',
        translate: async (payload, _candidate, scope) => {
          const sidecarCodec = scope.services.sidecarCodec.codecFor(SidecarDomain.TranslatedAssistantTurn);
          const trip = await routeOpenAIResponsesViaGeminiGenerateContent(payload, { sidecarCodec });
          if (trip.type === 'input-error') return trip;
          const { model: _droppedModel, ...body } = trip.target;
          return {
            ...trip,
            target: body,
          };
        },
        onInputError: openaiResponsesInputProtocolError,
      }),
      targets: { target: options.targets.geminiGenerateContent },
    },
  );

  return chatOperationFacts<'openaiResponses'>().compose('chat:openai-responses:body', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      auth: required<GatewayAuth>(),
      requestedModel: required<string>(),
      candidate: required<ModelCandidate>(),
      payload: required<CanonicalOpenAIResponsesPayload>(),
      targetApi: optional<ChatTargetApi>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiResponses'>>(),
      selectedCandidate: optional<SelectedCandidate>(),
      usage: optional<Deferred<readonly UsageEntry[]>>(),
    },
    stages: [
      shapeOpenAIResponsesBodyRequestStage,
      compactTriggerStage,
      collaborationShimStage,
      createOpenAIResponsesHostedToolsStage({
        subRequests: options.subRequests,
        ...(options.maxBufferBytes !== undefined ? { maxBufferBytes: options.maxBufferBytes } : {}),
      }),
    ],
    ending: routeOpenAIResponsesTargetStage,
    targets: {
      native: egress,
      openaiChatCompletions: viaOpenAIChatCompletions,
      anthropicMessages: viaAnthropicMessages,
      geminiGenerateContent: viaGeminiGenerateContent,
    },
  });
};
