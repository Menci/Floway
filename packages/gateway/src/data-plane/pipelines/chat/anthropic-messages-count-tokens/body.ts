import { createAnthropicMessagesCountTokensEgressPipeline } from './egress.ts';
import { prepareAnthropicMessagesCountTokensBodyStage } from './stages/prepare-body.ts';
import { translateAnthropicCountTokensToGeminiStage } from './stages/translate-gemini.ts';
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
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import type {
  AnthropicMessagesRequestPayload,
  UpstreamKind,
  UpstreamOutcome,
  UpstreamPlugin,
} from '@floway-dev/upstream';

export interface CreateAnthropicMessagesCountTokensBodyPipelineOptions {
  readonly plugins: Readonly<Partial<Record<UpstreamKind, UpstreamPlugin>>>;
  readonly countTokensTargets: Pick<ChatCountTokensBodyTargets, 'geminiGenerateContentCountTokens'>;
}

export const createAnthropicMessagesCountTokensBodyPipeline = (
  options: CreateAnthropicMessagesCountTokensBodyPipelineOptions,
): ChatCountTokensBodyPipeline<'anthropicMessagesCountTokens'> => {
  const space = chatOperationFacts<'anthropicMessagesCountTokens'>();
  const egress = createAnthropicMessagesCountTokensEgressPipeline(options.plugins);

  const translateToGemini = space.compose('chat:anthropic-messages-count-tokens->gemini-generate-content-count-tokens', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      auth: required<GatewayAuth>(),
      requestedModel: required<string>(),
      candidate: required<ModelCandidate>(),
      payload: required<AnthropicMessagesRequestPayload>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'anthropicMessagesCountTokens'>>(),
      selectedCandidate: optional<SelectedCandidate>(),
    },
    stages: [],
    ending: translateAnthropicCountTokensToGeminiStage,
    targets: {
      target: options.countTokensTargets.geminiGenerateContentCountTokens,
    },
  });

  return space.compose('chat:anthropic-messages-count-tokens:body', {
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
      outcome: required<UpstreamOutcome<'anthropicMessagesCountTokens'>>(),
      selectedCandidate: optional<SelectedCandidate>(),
    },
    stages: [prepareAnthropicMessagesCountTokensBodyStage],
    ending: createChatCountTokensBodyDispatchStage({
      name: 'anthropic-messages-count-tokens:route-target',
      sourceOp: 'anthropicMessagesCountTokens',
      nativeTarget: 'anthropicMessages',
      translatedTarget: 'geminiGenerateContent',
    }),
    targets: {
      native: egress,
      geminiGenerateContent: translateToGemini,
    },
  });
};
