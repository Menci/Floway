import { gatewayCoreSpaces } from '../../../common/index.ts';
import {
  CHAT_BODY_REQUEST,
  CHAT_BODY_RESPONSE,
  createTranslateEdge,
  executePairwiseTranslation,
} from '../../common/index.ts';
import { anthropicMessagesInputError } from '../lib/encode-http.ts';
import { anthropicMessagesGenerateTarget } from '../lib/shape.ts';
import type { AnthropicMessagesStreamEventEx } from '@floway-dev/protocols/anthropic-messages';
import type { ProtocolFrame } from '@floway-dev/protocols/common';
import type { GeminiGenerateContentPayload } from '@floway-dev/protocols/gemini-generate-content';
import type {
  OpenAIChatCompletionsStreamEvent,
  OpenAIChatCompletionsStreamEventEx,
} from '@floway-dev/protocols/openai-chat-completions';
import {
  routeAnthropicMessagesViaGeminiGenerateContent,
  routeAnthropicMessagesViaOpenAIChatCompletions,
  routeAnthropicMessagesViaOpenAIResponses,
  type TranslateTrip,
} from '@floway-dev/translate';

export const routeAnthropicMessagesBodyStage = gatewayCoreSpaces.anthropicMessages.stage.branch({
  name: 'gateway:anthropic-messages:route-body',
  request: CHAT_BODY_REQUEST,
  shortCircuit: CHAT_BODY_RESPONSE,
  to: {
    self: {
      response: { needs: CHAT_BODY_RESPONSE },
    },
    openaiResponses: createTranslateEdge('openaiResponses'),
    openaiChatCompletions: createTranslateEdge('openaiChatCompletions'),
    geminiGenerateContent: createTranslateEdge('geminiGenerateContent'),
  },
  execute: async (req, scope) => {
    const targetApi = anthropicMessagesGenerateTarget.pick(req.model.endpoints);
    if (targetApi === 'anthropicMessages') {
      return await scope.to.self(req);
    }

    if (targetApi === 'openaiResponses') {
      const translated = await executePairwiseTranslation({
        sourceApi: 'anthropicMessages',
        targetApi: 'openaiResponses',
        candidate: req.candidate,
        payload: req.payload,
        scope,
        translate: (payload, options) => routeAnthropicMessagesViaOpenAIResponses(
          { ...payload.body, stream: true },
          options,
        ),
        renderInputError: anthropicMessagesInputError,
        callTarget: targetPayload => scope.to.openaiResponses({ ...req, payload: targetPayload }),
      });
      return translated.response;
    }

    if (targetApi === 'openaiChatCompletions') {
      const translated = await executePairwiseTranslation({
        sourceApi: 'anthropicMessages',
        targetApi: 'openaiChatCompletions',
        candidate: req.candidate,
        payload: req.payload,
        scope,
        translate: async (payload, options) => {
          const trip = await routeAnthropicMessagesViaOpenAIChatCompletions(
            { ...payload.body, stream: true },
            options,
          );
          if (trip.type === 'input-error') return trip;
          return {
            ...trip,
            events: frames => trip.events(frames as AsyncIterable<ProtocolFrame<OpenAIChatCompletionsStreamEvent>>),
          } satisfies TranslateTrip<
            typeof trip.target,
            AnthropicMessagesStreamEventEx,
            OpenAIChatCompletionsStreamEventEx
          >;
        },
        renderInputError: anthropicMessagesInputError,
        callTarget: targetPayload => scope.to.openaiChatCompletions({ ...req, payload: targetPayload }),
      });
      return translated.response;
    }

    const translated = await executePairwiseTranslation({
      sourceApi: 'anthropicMessages',
      targetApi: 'geminiGenerateContent',
      candidate: req.candidate,
      payload: req.payload,
      scope,
      translate: async (payload, options) => {
        const trip = await routeAnthropicMessagesViaGeminiGenerateContent(
          { ...payload.body, stream: true },
          options,
        );
        if (trip.type === 'input-error') return trip;
        const { model: _targetModel, ...targetBody } = trip.target;
        return {
          ...trip,
          target: targetBody as GeminiGenerateContentPayload,
        };
      },
      renderInputError: anthropicMessagesInputError,
      callTarget: targetPayload => scope.to.geminiGenerateContent({ ...req, payload: targetPayload }),
    });
    return translated.response;
  },
});
