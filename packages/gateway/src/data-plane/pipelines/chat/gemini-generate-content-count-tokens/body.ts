import { createGeminiGenerateContentCountTokensEgressPipeline } from './egress.ts';
import { translateGeminiCountTokensToAnthropicStage } from './stages/translate-anthropic.ts';
import type { ModelCandidate } from '../../../models/resolution.ts';
import type {
  ChatTargetApi,
  GatewayAuth,
  SelectedCandidate,
} from '../../common/facts.ts';
import {
  chatOperationFacts,
  type ChatCountTokensBodyPipeline,
  type ChatCountTokensBodyTargets,
} from '../common/facts.ts';
import { createChatCountTokensBodyDispatchStage } from '../common/stages/dispatch-count-tokens-body.ts';
import { geminiGenerateContentCountTokensTargetPicker } from '../gemini-generate-content/lib/shaping.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import type {
  UpstreamKind,
  UpstreamOutcome,
  UpstreamPayload,
  UpstreamPlugin,
} from '@floway-dev/upstream';

export interface CreateGeminiGenerateContentCountTokensBodyPipelineOptions {
  readonly plugins: Readonly<Partial<Record<UpstreamKind, UpstreamPlugin>>>;
  readonly countTokensTargets: Pick<ChatCountTokensBodyTargets, 'anthropicMessagesCountTokens'>;
}

export const createGeminiGenerateContentCountTokensBodyPipeline = (
  options: CreateGeminiGenerateContentCountTokensBodyPipelineOptions,
): ChatCountTokensBodyPipeline<'geminiGenerateContentCountTokens'> => {
  const space = chatOperationFacts<'geminiGenerateContentCountTokens'>();
  const egress = createGeminiGenerateContentCountTokensEgressPipeline(options.plugins);

  const translateToAnthropic = space.compose('chat:gemini-generate-content-count-tokens->anthropic-messages-count-tokens', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      auth: required<GatewayAuth>(),
      requestedModel: required<string>(),
      candidate: required<ModelCandidate>(),
      payload: required<UpstreamPayload<'geminiGenerateContentCountTokens'>>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'geminiGenerateContentCountTokens'>>(),
      selectedCandidate: optional<SelectedCandidate>(),
    },
    stages: [],
    ending: translateGeminiCountTokensToAnthropicStage,
    targets: { target: options.countTokensTargets.anthropicMessagesCountTokens },
  });

  return space.compose('chat:gemini-generate-content-count-tokens:body', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      auth: required<GatewayAuth>(),
      requestedModel: required<string>(),
      candidate: required<ModelCandidate>(),
      payload: required<UpstreamPayload<'geminiGenerateContentCountTokens'>>(),
      targetApi: optional<ChatTargetApi>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'geminiGenerateContentCountTokens'>>(),
      selectedCandidate: optional<SelectedCandidate>(),
    },
    stages: [],
    ending: createChatCountTokensBodyDispatchStage({
      name: 'dispatch:gemini-generate-content-count-tokens-body',
      sourceOp: 'geminiGenerateContentCountTokens',
      nativeTarget: 'geminiGenerateContent',
      translatedTarget: 'anthropicMessages',
      pickTarget: endpoints => geminiGenerateContentCountTokensTargetPicker.pick(endpoints),
    }),
    targets: {
      native: egress,
      anthropicMessages: translateToAnthropic,
    },
  });
};
