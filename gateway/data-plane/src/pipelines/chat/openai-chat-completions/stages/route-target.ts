import {
  translationEdge,
  type GatewayServices,
} from '../../../common/index.ts';
import { executePairwiseTranslation } from '../../common/index.ts';
import { openaiChatCompletionsInputError } from '../lib/errors.ts';
import { openaiChatCompletionsTargetPicker } from '../lib/shape.ts';
import type { TextValue } from '@floway-dev/json-shared';
import {
  defineBranch,
  required,
  service,
} from '@floway-dev/pipeline';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import {
  routeOpenAIChatCompletionsViaAnthropicMessages,
  routeOpenAIChatCompletionsViaGeminiGenerateContent,
  routeOpenAIChatCompletionsViaOpenAIChatCompletions,
  routeOpenAIChatCompletionsViaOpenAIResponses,
} from '@floway-dev/translate';
import type {
  OpenAIResponsesAction,
  ProtocolOperationResult,
  UpstreamModel,
} from '@floway-dev/upstream';

export const routeOpenAIChatCompletionsTargetStage = defineBranch({
  name: 'gateway:openai-chat-completions:route-target',
  services: service<GatewayServices>(),
  request: {
    model: required<UpstreamModel>(),
    payload: required<OpenAIChatCompletionsPayloadEx<TextValue>>(),
  },
  shortCircuit: {
    response: required<ProtocolOperationResult<'openaiChatCompletions'>>(),
  },
  to: {
    self: translationEdge<'openaiChatCompletions', 'openaiChatCompletions'>({}),
    anthropicMessages: translationEdge<'openaiChatCompletions', 'anthropicMessages'>({ anthropicBeta: required<readonly string[]>() }),
    openaiResponses: translationEdge<'openaiChatCompletions', 'openaiResponses'>({ action: required<OpenAIResponsesAction>() }),
    geminiGenerateContent: translationEdge<'openaiChatCompletions', 'geminiGenerateContent'>({}),
  },
  execute: async (req, scope) => {
    const targetApi = openaiChatCompletionsTargetPicker.pick(req.model);
    if (
      targetApi === 'openaiChatCompletions'
      && !scope.services.auth.clientSettings.openaiChatCompletionsNormalizeSameProtocolReasoning.value
    ) {
      return await scope.to.self(req);
    }
    const translation = {
      sourceApi: 'openaiChatCompletions',
      model: req.model,
      payload: { ...req.payload, stream: true },
      scope,
      renderInputError: openaiChatCompletionsInputError,
    } as const;
    if (targetApi === 'openaiChatCompletions') {
      return await executePairwiseTranslation({
        ...translation,
        targetApi: 'openaiChatCompletions',
        translate: routeOpenAIChatCompletionsViaOpenAIChatCompletions,
        callTarget: targetPayload => scope.to.self({ ...req, payload: targetPayload }),
      });
    }

    if (targetApi === 'anthropicMessages') {
      return await executePairwiseTranslation({
        ...translation,
        targetApi: 'anthropicMessages',
        translate: routeOpenAIChatCompletionsViaAnthropicMessages,
        callTarget: targetPayload => scope.to.anthropicMessages({
          ...req,
          payload: targetPayload,
          anthropicBeta: [],
        }),
      });
    }

    if (targetApi === 'openaiResponses') {
      return await executePairwiseTranslation({
        ...translation,
        targetApi: 'openaiResponses',
        translate: routeOpenAIChatCompletionsViaOpenAIResponses,
        callTarget: targetPayload => scope.to.openaiResponses({
          ...req,
          payload: targetPayload,
          action: 'generate',
        }),
      });
    }

    return await executePairwiseTranslation({
      ...translation,
      targetApi: 'geminiGenerateContent',
      translate: routeOpenAIChatCompletionsViaGeminiGenerateContent,
      callTarget: targetPayload => scope.to.geminiGenerateContent({ ...req, payload: targetPayload }),
    });
  },
});
