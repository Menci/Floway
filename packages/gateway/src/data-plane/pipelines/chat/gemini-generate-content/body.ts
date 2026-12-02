import { createGeminiGenerateContentEgressPipeline } from './egress.ts';
import {
  geminiGenerateContentTargetPicker,
  stripGeminiUnsupportedFieldsForTranslation,
} from './lib/shaping.ts';
import { suppressGeminiThoughtPartsStage } from './stages/suppress-thoughts.ts';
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
import { geminiInputProtocolError } from '../common/lib/protocol-errors.ts';
import { createChatBodyDispatchStage } from '../common/stages/dispatch-body.ts';
import { createPairwiseTranslateStage } from '../common/stages/translate.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required, type Deferred } from '@floway-dev/pipeline';
import {
  routeGeminiGenerateContentViaAnthropicMessages,
  routeGeminiGenerateContentViaOpenAIChatCompletions,
  routeGeminiGenerateContentViaOpenAIResponses,
} from '@floway-dev/translate';
import type {
  UpstreamKind,
  UpstreamOutcome,
  UpstreamPayload,
  UpstreamPlugin,
} from '@floway-dev/upstream';

export interface CreateGeminiGenerateContentBodyPipelineOptions {
  readonly plugins: Readonly<Partial<Record<UpstreamKind, UpstreamPlugin>>>;
  readonly targets: Pick<ChatBodyTargets, 'openaiChatCompletions' | 'anthropicMessages' | 'openaiResponses'>;
}

export const createGeminiGenerateContentBodyPipeline = (
  options: CreateGeminiGenerateContentBodyPipelineOptions,
): ChatBodyPipeline<'geminiGenerateContent'> => {
  const space = chatOperationFacts<'geminiGenerateContent'>();
  const egress = createGeminiGenerateContentEgressPipeline(options.plugins);

  const translateToChatCompletions = space.compose('chat:gemini-generate-content->openai-chat-completions', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      auth: required<GatewayAuth>(),
      requestedModel: required<string>(),
      candidate: required<ModelCandidate>(),
      payload: required<UpstreamPayload<'geminiGenerateContent'>>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'geminiGenerateContent'>>(),
      selectedCandidate: optional<SelectedCandidate>(),
      usage: optional<Deferred<readonly UsageEntry[]>>(),
    },
    stages: [suppressGeminiThoughtPartsStage],
    ending: createPairwiseTranslateStage({
      sourceOp: 'geminiGenerateContent',
      targetOp: 'openaiChatCompletions',
      targetApi: 'openaiChatCompletions',
      translate: async (payload, candidate, scope) => {
        const cleaned = stripGeminiUnsupportedFieldsForTranslation(payload);
        return await routeGeminiGenerateContentViaOpenAIChatCompletions(
          { ...cleaned, model: candidate.model.id },
          {
            sidecarCodec: scope.services.sidecarCodec.codecFor(SidecarDomain.TranslatedAssistantTurn),
            ...(candidate.model.limits.max_output_tokens !== undefined
              ? { fallbackMaxOutputTokens: candidate.model.limits.max_output_tokens }
              : {}),
          },
        );
      },
      onInputError: geminiInputProtocolError,
    }),
    targets: { target: options.targets.openaiChatCompletions },
  });

  const translateToAnthropic = space.compose('chat:gemini-generate-content->anthropic-messages', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      auth: required<GatewayAuth>(),
      requestedModel: required<string>(),
      candidate: required<ModelCandidate>(),
      payload: required<UpstreamPayload<'geminiGenerateContent'>>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'geminiGenerateContent'>>(),
      selectedCandidate: optional<SelectedCandidate>(),
      usage: optional<Deferred<readonly UsageEntry[]>>(),
    },
    stages: [suppressGeminiThoughtPartsStage],
    ending: createPairwiseTranslateStage({
      sourceOp: 'geminiGenerateContent',
      targetOp: 'anthropicMessages',
      targetApi: 'anthropicMessages',
      translate: async (payload, candidate, scope) => {
        const cleaned = stripGeminiUnsupportedFieldsForTranslation(payload);
        const trip = await routeGeminiGenerateContentViaAnthropicMessages(
          { ...cleaned, model: candidate.model.id },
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
      onInputError: geminiInputProtocolError,
    }),
    targets: { target: options.targets.anthropicMessages },
  });

  const translateToResponses = space.compose('chat:gemini-generate-content->openai-responses', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      auth: required<GatewayAuth>(),
      requestedModel: required<string>(),
      candidate: required<ModelCandidate>(),
      payload: required<UpstreamPayload<'geminiGenerateContent'>>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'geminiGenerateContent'>>(),
      selectedCandidate: optional<SelectedCandidate>(),
      usage: optional<Deferred<readonly UsageEntry[]>>(),
    },
    stages: [suppressGeminiThoughtPartsStage],
    ending: createPairwiseTranslateStage({
      sourceOp: 'geminiGenerateContent',
      targetOp: 'openaiResponses',
      targetApi: 'openaiResponses',
      translate: async (payload, candidate, scope) => {
        const cleaned = stripGeminiUnsupportedFieldsForTranslation(payload);
        return await routeGeminiGenerateContentViaOpenAIResponses(
          { ...cleaned, model: candidate.model.id },
          {
            sidecarCodec: scope.services.sidecarCodec.codecFor(SidecarDomain.TranslatedAssistantTurn),
            ...(candidate.model.limits.max_output_tokens !== undefined
              ? { fallbackMaxOutputTokens: candidate.model.limits.max_output_tokens }
              : {}),
          },
        );
      },
      onInputError: geminiInputProtocolError,
    }),
    targets: { target: options.targets.openaiResponses },
  });

  return space.compose('chat:gemini-generate-content:body', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      auth: required<GatewayAuth>(),
      requestedModel: required<string>(),
      candidate: required<ModelCandidate>(),
      payload: required<UpstreamPayload<'geminiGenerateContent'>>(),
      targetApi: optional<ChatTargetApi>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'geminiGenerateContent'>>(),
      selectedCandidate: optional<SelectedCandidate>(),
      usage: optional<Deferred<readonly UsageEntry[]>>(),
    },
    stages: [],
    ending: createChatBodyDispatchStage({
      name: 'dispatch:gemini-generate-content-body',
      sourceOp: 'geminiGenerateContent',
      pickTarget: endpoints => geminiGenerateContentTargetPicker.pick(endpoints),
    }),
    targets: {
      native: egress,
      openaiChatCompletions: translateToChatCompletions,
      anthropicMessages: translateToAnthropic,
      openaiResponses: translateToResponses,
    },
  });
};
