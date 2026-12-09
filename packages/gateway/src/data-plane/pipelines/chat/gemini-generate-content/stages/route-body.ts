import { gatewayCoreSpaces } from '../../../common/index.ts';
import {
  CHAT_BODY_REQUEST,
  CHAT_BODY_RESPONSE,
  createTranslateEdge,
  executePairwiseTranslation,
} from '../../common/index.ts';
import { geminiGenerateContentInputError } from '../lib/encode-http.ts';
import { geminiGenerateContentGenerateTarget } from '../lib/shape.ts';
import { required } from '@floway-dev/pipeline';
import {
  routeGeminiGenerateContentViaAnthropicMessages,
  routeGeminiGenerateContentViaOpenAIChatCompletions,
  routeGeminiGenerateContentViaOpenAIResponses,
} from '@floway-dev/translate';

export const routeGeminiGenerateContentBodyStage = gatewayCoreSpaces.geminiGenerateContent.stage.branch({
  name: 'gateway:gemini-generate-content:route-body',
  request: CHAT_BODY_REQUEST,
  shortCircuit: {
    'outbound.http.head': required,
    response: required,
  },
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
      return await executePairwiseTranslation({
        sourceApi: 'geminiGenerateContent',
        targetApi: 'openaiChatCompletions',
        upstream: req.upstream,
        model: req.model,
        payload: req.payload,
        scope,
        translate: routeGeminiGenerateContentViaOpenAIChatCompletions,
        renderInputError: geminiGenerateContentInputError,
        callTarget: targetPayload => scope.to.openaiChatCompletions({ ...req, payload: targetPayload }),
      });
    }

    if (targetApi === 'anthropicMessages') {
      return await executePairwiseTranslation({
        sourceApi: 'geminiGenerateContent',
        targetApi: 'anthropicMessages',
        upstream: req.upstream,
        model: req.model,
        payload: req.payload,
        scope,
        translate: routeGeminiGenerateContentViaAnthropicMessages,
        renderInputError: geminiGenerateContentInputError,
        callTarget: targetPayload => scope.to.anthropicMessages({
          ...req,
          payload: targetPayload,
          anthropicBeta: [],
        }),
      });
    }

    return await executePairwiseTranslation({
      sourceApi: 'geminiGenerateContent',
      targetApi: 'openaiResponses',
      upstream: req.upstream,
      model: req.model,
      payload: req.payload,
      scope,
      translate: routeGeminiGenerateContentViaOpenAIResponses,
      renderInputError: geminiGenerateContentInputError,
      callTarget: targetPayload => scope.to.openaiResponses({ ...req, payload: targetPayload }),
    });
  },
});
