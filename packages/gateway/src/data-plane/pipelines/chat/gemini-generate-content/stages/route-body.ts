import { gatewayCoreSpaces } from '../../../common/index.ts';
import {
  CHAT_BODY_REQUEST,
  CHAT_BODY_RESPONSE,
  createTranslateEdge,
  executePairwiseTranslation,
} from '../../common/index.ts';
import { geminiGenerateContentInputError } from '../lib/encode-http.ts';
import { geminiGenerateContentGenerateTarget } from '../lib/shape.ts';
import type { AnthropicMessagesRequest } from '@floway-dev/protocols/anthropic-messages';
import type { ProtocolFrame } from '@floway-dev/protocols/common';
import type { GeminiGenerateContentStreamEvent } from '@floway-dev/protocols/gemini-generate-content';
import type {
  OpenAIChatCompletionsStreamEvent,
  OpenAIChatCompletionsStreamEventEx,
} from '@floway-dev/protocols/openai-chat-completions';
import {
  routeGeminiGenerateContentViaAnthropicMessages,
  routeGeminiGenerateContentViaOpenAIChatCompletions,
  routeGeminiGenerateContentViaOpenAIResponses,
  type TranslateTrip,
} from '@floway-dev/translate';

export const routeGeminiGenerateContentBodyStage = gatewayCoreSpaces.geminiGenerateContent.stage.branch({
  name: 'gateway:gemini-generate-content:route-body',
  request: CHAT_BODY_REQUEST,
  shortCircuit: CHAT_BODY_RESPONSE,
  to: {
    self: {
      response: { needs: CHAT_BODY_RESPONSE },
    },
    openaiChatCompletions: createTranslateEdge('openaiChatCompletions'),
    anthropicMessages: createTranslateEdge('anthropicMessages'),
    openaiResponses: createTranslateEdge('openaiResponses'),
  },
  execute: async (req, scope) => {
    const targetApi = geminiGenerateContentGenerateTarget.pick(req.model.endpoints);
    if (targetApi === 'geminiGenerateContent') {
      return await scope.to.self(req);
    }

    if (targetApi === 'openaiChatCompletions') {
      const translated = await executePairwiseTranslation({
        sourceApi: 'geminiGenerateContent',
        targetApi: 'openaiChatCompletions',
        candidate: req.candidate,
        payload: req.payload,
        scope,
        translate: async (payload, options) => {
          const trip = await routeGeminiGenerateContentViaOpenAIChatCompletions(
            { ...payload, model: req.model.id },
            options,
          );
          if (trip.type === 'input-error') return trip;
          return {
            ...trip,
            events: frames => trip.events(frames as AsyncIterable<ProtocolFrame<OpenAIChatCompletionsStreamEvent>>),
          } satisfies TranslateTrip<
            typeof trip.target,
            GeminiGenerateContentStreamEvent,
            OpenAIChatCompletionsStreamEventEx
          >;
        },
        renderInputError: geminiGenerateContentInputError,
        callTarget: targetPayload => scope.to.openaiChatCompletions({ ...req, payload: targetPayload }),
      });
      return translated.response;
    }

    if (targetApi === 'anthropicMessages') {
      const translated = await executePairwiseTranslation({
        sourceApi: 'geminiGenerateContent',
        targetApi: 'anthropicMessages',
        candidate: req.candidate,
        payload: req.payload,
        scope,
        translate: async (payload, options) => {
          const trip = await routeGeminiGenerateContentViaAnthropicMessages(
            { ...payload, model: req.model.id },
            options,
          );
          if (trip.type === 'input-error') return trip;
          return {
            ...trip,
            target: { body: trip.target, anthropicBeta: [] } satisfies AnthropicMessagesRequest,
          };
        },
        renderInputError: geminiGenerateContentInputError,
        callTarget: targetPayload => scope.to.anthropicMessages({ ...req, payload: targetPayload }),
      });
      return translated.response;
    }

    const translated = await executePairwiseTranslation({
      sourceApi: 'geminiGenerateContent',
      targetApi: 'openaiResponses',
      candidate: req.candidate,
      payload: req.payload,
      scope,
      translate: (payload, options) => routeGeminiGenerateContentViaOpenAIResponses(
        { ...payload, model: req.model.id },
        options,
      ),
      renderInputError: geminiGenerateContentInputError,
      callTarget: targetPayload => scope.to.openaiResponses({ ...req, payload: targetPayload }),
    });
    return translated.response;
  },
});
