import { gatewayCoreSpaces } from '../../../common/index.ts';
import {
  CHAT_BODY_REQUEST,
  CHAT_BODY_RESPONSE,
  createTranslateEdge,
  executePairwiseTranslation,
} from '../../common/index.ts';
import { openaiChatCompletionsInputError } from '../lib/encode-http.ts';
import { openaiChatCompletionsTarget } from '../lib/shape.ts';
import { required } from '@floway-dev/pipeline';
import {
  routeOpenAIChatCompletionsViaAnthropicMessages,
  routeOpenAIChatCompletionsViaGeminiGenerateContent,
  routeOpenAIChatCompletionsViaOpenAIResponses,
} from '@floway-dev/translate';

export const routeOpenAIChatCompletionsBodyStage = gatewayCoreSpaces.openaiChatCompletions.stage.branch({
  name: 'gateway:openai-chat-completions:route-body',
  request: CHAT_BODY_REQUEST,
  shortCircuit: {
    'outbound.http.head': required,
    response: required,
  },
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
      return await executePairwiseTranslation({
        sourceApi: 'openaiChatCompletions',
        targetApi: 'anthropicMessages',
        upstream: req.upstream,
        model: req.model,
        payload: req.payload,
        scope,
        translate: (payload, options) => routeOpenAIChatCompletionsViaAnthropicMessages(
          { ...payload, stream: true },
          options,
        ),
        renderInputError: openaiChatCompletionsInputError,
        callTarget: targetPayload => scope.to.anthropicMessages({
          ...req,
          payload: targetPayload,
          anthropicBeta: [],
        }),
      });
    }

    if (targetApi === 'openaiResponses') {
      return await executePairwiseTranslation({
        sourceApi: 'openaiChatCompletions',
        targetApi: 'openaiResponses',
        upstream: req.upstream,
        model: req.model,
        payload: req.payload,
        scope,
        translate: (payload, options) => routeOpenAIChatCompletionsViaOpenAIResponses(
          { ...payload, stream: true },
          options,
        ),
        renderInputError: openaiChatCompletionsInputError,
        callTarget: targetPayload => scope.to.openaiResponses({ ...req, payload: targetPayload }),
      });
    }

    return await executePairwiseTranslation({
      sourceApi: 'openaiChatCompletions',
      targetApi: 'geminiGenerateContent',
      upstream: req.upstream,
      model: req.model,
      payload: req.payload,
      scope,
      translate: (payload, options) => routeOpenAIChatCompletionsViaGeminiGenerateContent(
        { ...payload, stream: true },
        options,
      ),
      renderInputError: openaiChatCompletionsInputError,
      callTarget: targetPayload => scope.to.geminiGenerateContent({ ...req, payload: targetPayload }),
    });
  },
});
