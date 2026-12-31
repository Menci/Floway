import {
  translationEdge,
  type GatewayServices,
} from '../../../common/index.ts';
import { executePairwiseTranslation } from '../../common/index.ts';
import { anthropicMessagesInputError } from '../lib/errors.ts';
import { anthropicMessagesGenerateTargetPicker } from '../lib/shape.ts';
import type { TextValue } from '@floway-dev/json-shared';
import {
  defineBranch,
  required,
  service,
} from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import {
  routeAnthropicMessagesViaGeminiGenerateContent,
  routeAnthropicMessagesViaOpenAIChatCompletions,
  routeAnthropicMessagesViaOpenAIResponses,
} from '@floway-dev/translate';
import type {
  OpenAIResponsesAction,
  ProtocolOperationResult,
  UpstreamModel,
} from '@floway-dev/upstream';

export const routeAnthropicMessagesTargetStage = defineBranch({
  name: 'gateway:anthropic-messages:route-target',
  services: service<GatewayServices>(),
  request: {
    model: required<UpstreamModel>(),
    payload: required<AnthropicMessagesPayload<TextValue>>(),
  },
  shortCircuit: {
    response: required<ProtocolOperationResult<'anthropicMessages'>>(),
  },
  to: {
    self: {},
    openaiResponses: translationEdge<'anthropicMessages', 'openaiResponses'>({ action: required<OpenAIResponsesAction>() }),
    openaiChatCompletions: translationEdge<'anthropicMessages', 'openaiChatCompletions'>({}),
    geminiGenerateContent: translationEdge<'anthropicMessages', 'geminiGenerateContent'>({}),
  },
  execute: async (req, scope) => {
    const targetApi = anthropicMessagesGenerateTargetPicker.pick(req.model);
    if (targetApi === 'anthropicMessages') {
      return await scope.to.self(req);
    }

    const translation = {
      sourceApi: 'anthropicMessages',
      model: req.model,
      payload: { ...req.payload, stream: true },
      scope,
      renderInputError: anthropicMessagesInputError,
    } as const;
    if (targetApi === 'openaiResponses') {
      return await executePairwiseTranslation({
        ...translation,
        targetApi: 'openaiResponses',
        translate: routeAnthropicMessagesViaOpenAIResponses,
        callTarget: targetPayload => scope.to.openaiResponses({
          ...req,
          payload: targetPayload,
          action: 'generate',
        }),
      });
    }

    if (targetApi === 'openaiChatCompletions') {
      return await executePairwiseTranslation({
        ...translation,
        targetApi: 'openaiChatCompletions',
        translate: routeAnthropicMessagesViaOpenAIChatCompletions,
        callTarget: targetPayload => scope.to.openaiChatCompletions({ ...req, payload: targetPayload }),
      });
    }

    return await executePairwiseTranslation({
      ...translation,
      targetApi: 'geminiGenerateContent',
      translate: routeAnthropicMessagesViaGeminiGenerateContent,
      callTarget: targetPayload => scope.to.geminiGenerateContent({ ...req, payload: targetPayload }),
    });
  },
});
