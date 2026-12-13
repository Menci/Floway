import type { GatewayServices } from '../../../common/index.ts';
import {
  chatTranslatedOpenAIResponsesEdge,
  chatTranslatedResponseEdge,
  executePairwiseTranslation,
} from '../../common/index.ts';
import { geminiGenerateContentInputError } from '../lib/errors.ts';
import { geminiGenerateContentGenerateTargetPicker } from '../lib/shape.ts';
import {
  defineBranch,
  required,
  service,
} from '@floway-dev/pipeline';
import type { AnthropicMessagesPayloadEx } from '@floway-dev/protocols/anthropic-messages';
import type { TextValue } from '@floway-dev/protocols/common';
import type { GeminiGenerateContentPayloadEx } from '@floway-dev/protocols/gemini-generate-content';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import {
  routeGeminiGenerateContentViaAnthropicMessages,
  routeGeminiGenerateContentViaOpenAIChatCompletions,
  routeGeminiGenerateContentViaOpenAIResponses,
} from '@floway-dev/translate';
import type {
  OpenAIResponsesAction,
  ProtocolOperationResult,
  UpstreamModel,
} from '@floway-dev/upstream';

export const routeGeminiGenerateContentTargetStage = defineBranch({
  name: 'gateway:gemini-generate-content:route-target',
  services: service<GatewayServices>(),
  request: {
    model: required<UpstreamModel>(),
    payload: required<GeminiGenerateContentPayloadEx<TextValue>>(),
  },
  shortCircuit: {
    response: required<ProtocolOperationResult<'geminiGenerateContent'>>(),
  },
  to: {
    self: {},
    openaiChatCompletions: {
      request: {
        provides: {
          payload: required<OpenAIChatCompletionsPayloadEx<TextValue>>(),
        },
      },
      response: chatTranslatedResponseEdge<'geminiGenerateContent', 'openaiChatCompletions'>(),
    },
    anthropicMessages: {
      request: {
        provides: {
          payload: required<AnthropicMessagesPayloadEx<TextValue>>(),
          anthropicBeta: required<readonly string[]>(),
        },
      },
      response: chatTranslatedResponseEdge<'geminiGenerateContent', 'anthropicMessages'>(),
    },
    openaiResponses: {
      request: {
        provides: {
          payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
          action: required<OpenAIResponsesAction>(),
        },
      },
      response: chatTranslatedOpenAIResponsesEdge<'geminiGenerateContent'>(),
    },
  },
  execute: async (req, scope) => {
    const targetApi = geminiGenerateContentGenerateTargetPicker.pick(req.model.endpoints);
    if (targetApi === 'geminiGenerateContent') {
      return await scope.to.self(req);
    }

    if (targetApi === 'openaiChatCompletions') {
      return await executePairwiseTranslation({
        sourceApi: 'geminiGenerateContent',
        targetApi: 'openaiChatCompletions',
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
      model: req.model,
      payload: req.payload,
      scope,
      translate: routeGeminiGenerateContentViaOpenAIResponses,
      renderInputError: geminiGenerateContentInputError,
      callTarget: async targetPayload => {
        const { 'openaiResponses.stateful.linkTarget': _discarded, ...res } = await scope.to.openaiResponses({
          ...req,
          payload: targetPayload,
          action: 'generate',
        });
        return res;
      },
    });
  },
});
