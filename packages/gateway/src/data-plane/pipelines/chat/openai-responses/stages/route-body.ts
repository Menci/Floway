import { gatewayCoreSpaces } from '../../../common/space.ts';
import { createTranslateEdge, executePairwiseTranslation } from '../../common/lib/translate.ts';
import { CHAT_BODY_REQUEST, CHAT_BODY_RESPONSE } from '../../common/space.ts';
import { openaiResponsesInputError, openaiResponsesTarget } from '../space.ts';
import {
  routeOpenAIResponsesViaAnthropicMessages,
  routeOpenAIResponsesViaGeminiGenerateContent,
  routeOpenAIResponsesViaOpenAIChatCompletions,
} from '@floway-dev/translate';

export const routeOpenAIResponsesBodyStage = gatewayCoreSpaces.openaiResponses.stage.branch({
  name: 'gateway:openai-responses:route-body',
  request: CHAT_BODY_REQUEST,
  shortCircuit: CHAT_BODY_RESPONSE,
  to: {
    self: {
      response: {
        needs: CHAT_BODY_RESPONSE,
      },
    },
    anthropicMessages: createTranslateEdge('anthropicMessages'),
    geminiGenerateContent: createTranslateEdge('geminiGenerateContent'),
    openaiChatCompletions: createTranslateEdge('openaiChatCompletions'),
  },
  execute: async (req, scope) => {
    const targetApi = openaiResponsesTarget.pick(req.model.endpoints);
    if (targetApi === 'openaiResponses') {
      return await scope.to.self(req);
    }

    if (targetApi === 'anthropicMessages') {
      return await executePairwiseTranslation({
        sourceApi: 'openaiResponses',
        targetApi: 'anthropicMessages',
        upstream: req.upstream,
        model: req.model,
        payload: req.payload,
        scope,
        translate: (payload, options) => routeOpenAIResponsesViaAnthropicMessages({ ...payload, stream: true as const }, options),
        renderInputError: error => openaiResponsesInputError(error),
        callTarget: targetPayload => scope.to.anthropicMessages({
          ...req,
          payload: targetPayload,
          anthropicBeta: [],
        }),
      });
    }

    if (targetApi === 'geminiGenerateContent') {
      return await executePairwiseTranslation({
        sourceApi: 'openaiResponses',
        targetApi: 'geminiGenerateContent',
        upstream: req.upstream,
        model: req.model,
        payload: req.payload,
        scope,
        translate: (payload, options) => routeOpenAIResponsesViaGeminiGenerateContent({ ...payload, stream: true as const }, options),
        renderInputError: error => openaiResponsesInputError(error),
        callTarget: targetPayload => scope.to.geminiGenerateContent({ ...req, payload: targetPayload }),
      });
    }

    return await executePairwiseTranslation({
      sourceApi: 'openaiResponses',
      targetApi: 'openaiChatCompletions',
      upstream: req.upstream,
      model: req.model,
      payload: req.payload,
      scope,
      translate: (payload, options) => routeOpenAIResponsesViaOpenAIChatCompletions({ ...payload, stream: true as const }, options),
      renderInputError: error => openaiResponsesInputError(error),
      callTarget: targetPayload => scope.to.openaiChatCompletions({ ...req, payload: targetPayload }),
    });
  },
});
