import { gatewayCoreSpaces } from '../../../common/index.ts';
import {
  CHAT_ANTHROPIC_BODY_REQUEST,
  CHAT_BODY_RESPONSE,
  createTranslateEdge,
  executePairwiseTranslation,
} from '../../common/index.ts';
import { anthropicMessagesInputError } from '../lib/encode-http.ts';
import { anthropicMessagesGenerateTarget } from '../lib/shape.ts';
import { required } from '@floway-dev/pipeline';
import {
  routeAnthropicMessagesViaGeminiGenerateContent,
  routeAnthropicMessagesViaOpenAIChatCompletions,
  routeAnthropicMessagesViaOpenAIResponses,
} from '@floway-dev/translate';

export const routeAnthropicMessagesBodyStage = gatewayCoreSpaces.anthropicMessages.stage.branch({
  name: 'gateway:anthropic-messages:route-body',
  request: CHAT_ANTHROPIC_BODY_REQUEST,
  shortCircuit: {
    'outbound.http.head': required,
    response: required,
  },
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
      return await executePairwiseTranslation({
        sourceApi: 'anthropicMessages',
        targetApi: 'openaiResponses',
        upstream: req.upstream,
        model: req.model,
        payload: req.payload,
        scope,
        translate: (payload, options) => routeAnthropicMessagesViaOpenAIResponses(
          { ...payload, stream: true },
          options,
        ),
        renderInputError: anthropicMessagesInputError,
        callTarget: targetPayload => scope.to.openaiResponses({ ...req, payload: targetPayload }),
      });
    }

    if (targetApi === 'openaiChatCompletions') {
      return await executePairwiseTranslation({
        sourceApi: 'anthropicMessages',
        targetApi: 'openaiChatCompletions',
        upstream: req.upstream,
        model: req.model,
        payload: req.payload,
        scope,
        translate: (payload, options) => routeAnthropicMessagesViaOpenAIChatCompletions(
          { ...payload, stream: true },
          options,
        ),
        renderInputError: anthropicMessagesInputError,
        callTarget: targetPayload => scope.to.openaiChatCompletions({ ...req, payload: targetPayload }),
      });
    }

    return await executePairwiseTranslation({
      sourceApi: 'anthropicMessages',
      targetApi: 'geminiGenerateContent',
      upstream: req.upstream,
      model: req.model,
      payload: req.payload,
      scope,
      translate: (payload, options) => routeAnthropicMessagesViaGeminiGenerateContent(
        { ...payload, stream: true },
        options,
      ),
      renderInputError: anthropicMessagesInputError,
      callTarget: targetPayload => scope.to.geminiGenerateContent({ ...req, payload: targetPayload }),
    });
  },
});
