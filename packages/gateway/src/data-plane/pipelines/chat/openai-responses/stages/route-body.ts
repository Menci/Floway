import { gatewayCoreSpaces } from '../../../common/space.ts';
import { CHAT_BODY_REQUEST, CHAT_BODY_RESPONSE } from '../../common/space.ts';
import { createTranslateEdge, executePairwiseTranslation } from '../../common/translate.ts';
import { openaiResponsesInputProtocolError, openaiResponsesTarget } from '../space.ts';
import type { ProtocolFrame } from '@floway-dev/protocols/common';
import type { OpenAIChatCompletionsStreamEvent } from '@floway-dev/protocols/openai-chat-completions';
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
      const translated = await executePairwiseTranslation({
        sourceApi: 'openaiResponses',
        targetApi: 'anthropicMessages',
        candidate: req.candidate,
        payload: req.payload,
        scope,
        translate: async (payload, options) => {
          const trip = await routeOpenAIResponsesViaAnthropicMessages({ ...payload, stream: true as const }, options);
          if (trip.type === 'input-error') return trip;
          return { ...trip, target: { body: trip.target, anthropicBeta: [] } };
        },
        renderInputError: error => openaiResponsesInputProtocolError(error),
        callTarget: targetPayload => scope.to.anthropicMessages({ ...req, payload: targetPayload }),
      });
      return translated.response;
    }

    if (targetApi === 'geminiGenerateContent') {
      const translated = await executePairwiseTranslation({
        sourceApi: 'openaiResponses',
        targetApi: 'geminiGenerateContent',
        candidate: req.candidate,
        payload: req.payload,
        scope,
        translate: async (payload, options) => {
          const trip = await routeOpenAIResponsesViaGeminiGenerateContent({ ...payload, stream: true as const }, options);
          if (trip.type === 'input-error') return trip;
          const { model: _model, ...target } = trip.target;
          return { ...trip, target };
        },
        renderInputError: error => openaiResponsesInputProtocolError(error),
        callTarget: targetPayload => scope.to.geminiGenerateContent({ ...req, payload: targetPayload }),
      });
      return translated.response;
    }

    const translated = await executePairwiseTranslation({
      sourceApi: 'openaiResponses',
      targetApi: 'openaiChatCompletions',
      candidate: req.candidate,
      payload: req.payload,
      scope,
      translate: async (payload, options) => {
        const trip = await routeOpenAIResponsesViaOpenAIChatCompletions({ ...payload, stream: true as const }, options);
        if (trip.type === 'input-error') return trip;
        // `readOpenAIChatCompletionsEvents` handles `OpenAIChatCompletionsErrorEvent`
        // (`chunk.error`) at runtime; widen only the target stream frame signature.
        return {
          ...trip,
          events: frames => trip.events(frames as AsyncIterable<ProtocolFrame<OpenAIChatCompletionsStreamEvent>>),
        };
      },
      renderInputError: error => openaiResponsesInputProtocolError(error),
      callTarget: targetPayload => scope.to.openaiChatCompletions({ ...req, payload: targetPayload }),
    });
    return translated.response;
  },
});
