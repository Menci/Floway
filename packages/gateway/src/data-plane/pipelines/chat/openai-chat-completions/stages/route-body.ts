import { gatewayCoreSpaces } from '../../../common/index.ts';
import {
  CHAT_BODY_REQUEST,
  CHAT_BODY_RESPONSE,
  createTranslateEdge,
  executePairwiseTranslation,
} from '../../common/index.ts';
import { openaiChatCompletionsInputError } from '../lib/encode-http.ts';
import { openaiChatCompletionsTarget } from '../lib/shape.ts';
import type { AnthropicMessagesStreamEventEx } from '@floway-dev/protocols/anthropic-messages';
import type { ProtocolFrame } from '@floway-dev/protocols/common';
import type { GeminiGenerateContentPayload } from '@floway-dev/protocols/gemini-generate-content';
import type { OpenAIChatCompletionsStreamEventEx } from '@floway-dev/protocols/openai-chat-completions';
import {
  routeOpenAIChatCompletionsViaAnthropicMessages,
  routeOpenAIChatCompletionsViaGeminiGenerateContent,
  routeOpenAIChatCompletionsViaOpenAIResponses,
  type TranslateTrip,
} from '@floway-dev/translate';
import type { AnthropicMessagesUpstreamPayload } from '@floway-dev/upstream';

export const routeOpenAIChatCompletionsBodyStage = gatewayCoreSpaces.openaiChatCompletions.stage.branch({
  name: 'gateway:openai-chat-completions:route-body',
  request: CHAT_BODY_REQUEST,
  shortCircuit: CHAT_BODY_RESPONSE,
  to: {
    self: {
      response: { needs: CHAT_BODY_RESPONSE },
    },
    anthropicMessages: createTranslateEdge('anthropicMessages'),
    openaiResponses: createTranslateEdge('openaiResponses'),
    geminiGenerateContent: createTranslateEdge('geminiGenerateContent'),
  },
  execute: async (req, scope) => {
    const targetApi = openaiChatCompletionsTarget.pick(req.model.endpoints);
    if (targetApi === 'openaiChatCompletions') {
      return await scope.to.self(req);
    }

    if (targetApi === 'anthropicMessages') {
      const translated = await executePairwiseTranslation({
        sourceApi: 'openaiChatCompletions',
        targetApi: 'anthropicMessages',
        candidate: req.candidate,
        payload: req.payload,
        scope,
        translate: async (payload, options) => {
          const trip = await routeOpenAIChatCompletionsViaAnthropicMessages(
            { ...payload, stream: true },
            options,
          );
          if (trip.type === 'input-error') return trip;
          return {
            ...trip,
            target: { body: trip.target, anthropicBeta: [] } satisfies AnthropicMessagesUpstreamPayload,
            events: frames => trip.events(frames) as AsyncGenerator<ProtocolFrame<OpenAIChatCompletionsStreamEventEx>>,
          } satisfies TranslateTrip<
            AnthropicMessagesUpstreamPayload,
            OpenAIChatCompletionsStreamEventEx,
            AnthropicMessagesStreamEventEx
          >;
        },
        renderInputError: openaiChatCompletionsInputError,
        callTarget: targetPayload => scope.to.anthropicMessages({ ...req, payload: targetPayload }),
      });
      return translated.response;
    }

    if (targetApi === 'openaiResponses') {
      const translated = await executePairwiseTranslation({
        sourceApi: 'openaiChatCompletions',
        targetApi: 'openaiResponses',
        candidate: req.candidate,
        payload: req.payload,
        scope,
        translate: async (payload, options) => {
          const trip = await routeOpenAIChatCompletionsViaOpenAIResponses(
            { ...payload, stream: true },
            options,
          );
          if (trip.type === 'input-error') return trip;
          return {
            ...trip,
            events: frames => trip.events(frames) as AsyncGenerator<ProtocolFrame<OpenAIChatCompletionsStreamEventEx>>,
          };
        },
        renderInputError: openaiChatCompletionsInputError,
        callTarget: targetPayload => scope.to.openaiResponses({ ...req, payload: targetPayload }),
      });
      return translated.response;
    }

    const translated = await executePairwiseTranslation({
      sourceApi: 'openaiChatCompletions',
      targetApi: 'geminiGenerateContent',
      candidate: req.candidate,
      payload: req.payload,
      scope,
      translate: async (payload, options) => {
        const trip = await routeOpenAIChatCompletionsViaGeminiGenerateContent(
          { ...payload, stream: true },
          options,
        );
        if (trip.type === 'input-error') return trip;
        const { model: _targetModel, ...targetBody } = trip.target;
        return {
          ...trip,
          target: targetBody as GeminiGenerateContentPayload,
          events: frames => trip.events(frames) as AsyncGenerator<ProtocolFrame<OpenAIChatCompletionsStreamEventEx>>,
        };
      },
      renderInputError: openaiChatCompletionsInputError,
      callTarget: targetPayload => scope.to.geminiGenerateContent({ ...req, payload: targetPayload }),
    });
    return translated.response;
  },
});
