import { createOpenAIChatCompletionsEgressPipeline } from './egress.ts';
import { openaiChatCompletionsTargetPicker } from './lib/shaping.ts';
import type { ModelCandidate } from '../../../models/resolution.ts';
import type {
  ChatTargetApi,
  GatewayAuth,
  SelectedCandidate,
  UsageEntry,
} from '../../common/facts.ts';
import { SidecarDomain } from '../../common/lib/sidecar-codec.ts';
import {
  chatOperationFacts,
  type ChatBodyPipeline,
  type ChatBodyTargets,
} from '../common/facts.ts';
import { openaiChatCompletionsInputProtocolError } from '../common/lib/protocol-errors.ts';
import { createChatBodyDispatchStage } from '../common/stages/dispatch-body.ts';
import { createPairwiseTranslateStage } from '../common/stages/translate.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required, type Deferred } from '@floway-dev/pipeline';
import {
  routeOpenAIChatCompletionsViaAnthropicMessages,
  routeOpenAIChatCompletionsViaGeminiGenerateContent,
  routeOpenAIChatCompletionsViaOpenAIResponses,
} from '@floway-dev/translate';
import type {
  UpstreamKind,
  UpstreamOutcome,
  UpstreamPayload,
  UpstreamPlugin,
} from '@floway-dev/upstream';

export interface CreateOpenAIChatCompletionsBodyPipelineOptions {
  readonly plugins: Readonly<Partial<Record<UpstreamKind, UpstreamPlugin>>>;
  readonly targets: Pick<ChatBodyTargets, 'anthropicMessages' | 'openaiResponses' | 'geminiGenerateContent'>;
}

export const createOpenAIChatCompletionsBodyPipeline = (
  options: CreateOpenAIChatCompletionsBodyPipelineOptions,
): ChatBodyPipeline<'openaiChatCompletions'> => {
  const space = chatOperationFacts<'openaiChatCompletions'>();
  const egress = createOpenAIChatCompletionsEgressPipeline(options.plugins);

  const translateToAnthropic = space.compose('chat:openai-chat-completions->anthropic-messages', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      auth: required<GatewayAuth>(),
      requestedModel: required<string>(),
      candidate: required<ModelCandidate>(),
      payload: required<UpstreamPayload<'openaiChatCompletions'>>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
      selectedCandidate: optional<SelectedCandidate>(),
      usage: optional<Deferred<readonly UsageEntry[]>>(),
    },
    stages: [],
    ending: createPairwiseTranslateStage({
      sourceOp: 'openaiChatCompletions',
      targetOp: 'anthropicMessages',
      targetApi: 'anthropicMessages',
      translate: async (payload, candidate, scope) => {
        // Translation trips always produce an event stream; non-streaming
        // client delivery is handled by the outer encode stage.
        const trip = await routeOpenAIChatCompletionsViaAnthropicMessages(
          { ...payload, model: candidate.model.id, stream: true },
          {
            sidecarCodec: scope.services.sidecarCodec.codecFor(SidecarDomain.TranslatedAssistantTurn),
            ...(candidate.model.limits.max_output_tokens !== undefined
              ? { fallbackMaxOutputTokens: candidate.model.limits.max_output_tokens }
              : {}),
          },
        );
        if (trip.type === 'input-error') return trip;
        return {
          ...trip,
          target: { body: trip.target, anthropicBeta: [] },
        };
      },
      onInputError: openaiChatCompletionsInputProtocolError,
    }),
    targets: { target: options.targets.anthropicMessages },
  });

  const translateToResponses = space.compose('chat:openai-chat-completions->openai-responses', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      auth: required<GatewayAuth>(),
      requestedModel: required<string>(),
      candidate: required<ModelCandidate>(),
      payload: required<UpstreamPayload<'openaiChatCompletions'>>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
      selectedCandidate: optional<SelectedCandidate>(),
      usage: optional<Deferred<readonly UsageEntry[]>>(),
    },
    stages: [],
    ending: createPairwiseTranslateStage({
      sourceOp: 'openaiChatCompletions',
      targetOp: 'openaiResponses',
      targetApi: 'openaiResponses',
      translate: async (payload, candidate, scope) =>
        await routeOpenAIChatCompletionsViaOpenAIResponses(
          { ...payload, model: candidate.model.id, stream: true },
          {
            sidecarCodec: scope.services.sidecarCodec.codecFor(SidecarDomain.TranslatedAssistantTurn),
          },
        ),
      onInputError: openaiChatCompletionsInputProtocolError,
    }),
    targets: { target: options.targets.openaiResponses },
  });

  const translateToGemini = space.compose('chat:openai-chat-completions->gemini-generate-content', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      auth: required<GatewayAuth>(),
      requestedModel: required<string>(),
      candidate: required<ModelCandidate>(),
      payload: required<UpstreamPayload<'openaiChatCompletions'>>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
      selectedCandidate: optional<SelectedCandidate>(),
      usage: optional<Deferred<readonly UsageEntry[]>>(),
    },
    stages: [],
    ending: createPairwiseTranslateStage({
      sourceOp: 'openaiChatCompletions',
      targetOp: 'geminiGenerateContent',
      targetApi: 'geminiGenerateContent',
      translate: async (payload, candidate, scope) => {
        const trip = await routeOpenAIChatCompletionsViaGeminiGenerateContent(
          { ...payload, model: candidate.model.id, stream: true },
          {
            sidecarCodec: scope.services.sidecarCodec.codecFor(SidecarDomain.TranslatedAssistantTurn),
          },
        );
        if (trip.type === 'input-error') return trip;
        const { model: _model, ...body } = trip.target;
        return { ...trip, target: body };
      },
      onInputError: openaiChatCompletionsInputProtocolError,
    }),
    targets: { target: options.targets.geminiGenerateContent },
  });

  return space.compose('chat:openai-chat-completions:body', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      auth: required<GatewayAuth>(),
      requestedModel: required<string>(),
      candidate: required<ModelCandidate>(),
      payload: required<UpstreamPayload<'openaiChatCompletions'>>(),
      targetApi: optional<ChatTargetApi>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
      selectedCandidate: optional<SelectedCandidate>(),
      usage: optional<Deferred<readonly UsageEntry[]>>(),
    },
    stages: [],
    ending: createChatBodyDispatchStage({
      name: 'dispatch:openai-chat-completions-body',
      sourceOp: 'openaiChatCompletions',
      pickTarget: endpoints => openaiChatCompletionsTargetPicker.pick(endpoints),
    }),
    targets: {
      native: egress,
      anthropicMessages: translateToAnthropic,
      openaiResponses: translateToResponses,
      geminiGenerateContent: translateToGemini,
    },
  });
};
