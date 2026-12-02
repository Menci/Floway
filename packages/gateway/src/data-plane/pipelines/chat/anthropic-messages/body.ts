import { createAnthropicMessagesEgressPipeline } from './egress.ts';
import { answerClaudeCodeProbeStage } from './stages/answer-claude-code-probe.ts';
import { prepareAnthropicMessagesTargetStage } from './stages/prepare-target.ts';
import { routeAnthropicMessagesTargetStage } from './stages/route-target.ts';
import { shapeAnthropicMessagesBodyRequestStage } from './stages/shape-body-request.ts';
import { createAnthropicMessagesWebSearchShimStage } from './stages/web-search-shim.ts';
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
import { anthropicInputProtocolError } from '../common/lib/protocol-errors.ts';
import { createPairwiseTranslateStage } from '../common/stages/translate.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required, type Deferred } from '@floway-dev/pipeline';
import {
  routeAnthropicMessagesViaGeminiGenerateContent,
  routeAnthropicMessagesViaOpenAIChatCompletions,
  routeAnthropicMessagesViaOpenAIResponses,
} from '@floway-dev/translate';
import type {
  AnthropicMessagesRequestPayload,
  UpstreamKind,
  UpstreamOutcome,
  UpstreamPlugin,
} from '@floway-dev/upstream';

export interface CreateAnthropicMessagesBodyPipelineOptions {
  readonly plugins: Readonly<Partial<Record<UpstreamKind, UpstreamPlugin>>>;
  readonly targets: Pick<ChatBodyTargets, 'openaiResponses' | 'openaiChatCompletions' | 'geminiGenerateContent'>;
  readonly subRequests: Pick<GatewaySubRequestEntries, 'localWebSearchQuery'>;
  readonly maxBufferBytes?: number;
}

const translateEntrySlots = () => ({
  'http.headers': required<HttpHeaders>(),
  auth: required<GatewayAuth>(),
  requestedModel: required<string>(),
  candidate: required<ModelCandidate>(),
  payload: required<AnthropicMessagesRequestPayload>(),
});

const translateExitSlots = () => ({
  http: required<HttpResponseFact | null>(),
  outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
  selectedCandidate: optional<SelectedCandidate>(),
  usage: optional<Deferred<readonly UsageEntry[]>>(),
});

export const createAnthropicMessagesBodyPipeline = (
  options: CreateAnthropicMessagesBodyPipelineOptions,
): ChatBodyPipeline<'anthropicMessages'> => {
  const egress = createAnthropicMessagesEgressPipeline(options.plugins);

  const viaOpenAIResponses = chatOperationFacts<'anthropicMessages'>().compose(
    'anthropic-messages:translate:openai-responses',
    {
      entry: translateEntrySlots(),
      exit: translateExitSlots(),
      stages: [],
      ending: createPairwiseTranslateStage({
        sourceOp: 'anthropicMessages',
        targetOp: 'openaiResponses',
        targetApi: 'openaiResponses',
        translate: async (payload, _candidate, scope) => {
          const sidecarCodec = scope.services.sidecarCodec.codecFor(SidecarDomain.TranslatedAssistantTurn);
          // Translate only `payload.body` so Anthropic beta flags stay isolated.
          return await routeAnthropicMessagesViaOpenAIResponses(payload.body, { sidecarCodec });
        },
        onInputError: anthropicInputProtocolError,
      }),
      targets: { target: options.targets.openaiResponses },
    },
  );

  const viaOpenAIChatCompletions = chatOperationFacts<'anthropicMessages'>().compose(
    'anthropic-messages:translate:openai-chat-completions',
    {
      entry: translateEntrySlots(),
      exit: translateExitSlots(),
      stages: [],
      ending: createPairwiseTranslateStage({
        sourceOp: 'anthropicMessages',
        targetOp: 'openaiChatCompletions',
        targetApi: 'openaiChatCompletions',
        translate: async (payload, _candidate, scope) => {
          const sidecarCodec = scope.services.sidecarCodec.codecFor(SidecarDomain.TranslatedAssistantTurn);
          return await routeAnthropicMessagesViaOpenAIChatCompletions(payload.body, { sidecarCodec });
        },
        onInputError: anthropicInputProtocolError,
      }),
      targets: { target: options.targets.openaiChatCompletions },
    },
  );

  const viaGeminiGenerateContent = chatOperationFacts<'anthropicMessages'>().compose(
    'anthropic-messages:translate:gemini-generate-content',
    {
      entry: translateEntrySlots(),
      exit: translateExitSlots(),
      stages: [],
      ending: createPairwiseTranslateStage({
        sourceOp: 'anthropicMessages',
        targetOp: 'geminiGenerateContent',
        targetApi: 'geminiGenerateContent',
        translate: async (payload, _candidate, scope) => {
          const sidecarCodec = scope.services.sidecarCodec.codecFor(SidecarDomain.TranslatedAssistantTurn);
          const trip = await routeAnthropicMessagesViaGeminiGenerateContent(payload.body, { sidecarCodec });
          if (trip.type === 'input-error') return trip;
          const { model: _droppedModel, ...body } = trip.target;
          return {
            ...trip,
            target: body,
          };
        },
        onInputError: anthropicInputProtocolError,
      }),
      targets: { target: options.targets.geminiGenerateContent },
    },
  );

  return chatOperationFacts<'anthropicMessages'>().compose('chat:anthropic-messages:body', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      auth: required<GatewayAuth>(),
      requestedModel: required<string>(),
      candidate: required<ModelCandidate>(),
      payload: required<AnthropicMessagesRequestPayload>(),
      targetApi: optional<ChatTargetApi>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
      selectedCandidate: optional<SelectedCandidate>(),
      usage: optional<Deferred<readonly UsageEntry[]>>(),
    },
    stages: [
      answerClaudeCodeProbeStage,
      prepareAnthropicMessagesTargetStage,
      createAnthropicMessagesWebSearchShimStage({
        subRequests: options.subRequests,
        ...(options.maxBufferBytes !== undefined ? { maxBufferBytes: options.maxBufferBytes } : {}),
      }),
      shapeAnthropicMessagesBodyRequestStage,
    ],
    ending: routeAnthropicMessagesTargetStage,
    targets: {
      native: egress,
      openaiResponses: viaOpenAIResponses,
      openaiChatCompletions: viaOpenAIChatCompletions,
      geminiGenerateContent: viaGeminiGenerateContent,
    },
  });
};
