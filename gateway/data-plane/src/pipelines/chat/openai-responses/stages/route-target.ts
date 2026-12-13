import type { GatewayServices } from '../../../common/index.ts';
import {
  chatTranslatedResponseEdge,
  executePairwiseTranslation,
} from '../../common/index.ts';
import { openaiResponsesInputError } from '../lib/errors.ts';
import { openaiResponsesTargetPicker } from '../lib/shape.ts';
import {
  defineBranch,
  required,
  service,
} from '@floway-dev/pipeline';
import type { AnthropicMessagesPayloadEx } from '@floway-dev/protocols/anthropic-messages';
import { materializeLazyTextInValue } from '@floway-dev/protocols/common';
import type { GeminiGenerateContentPayloadEx } from '@floway-dev/protocols/gemini-generate-content';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import {
  routeOpenAIResponsesViaAnthropicMessages,
  routeOpenAIResponsesViaGeminiGenerateContent,
  routeOpenAIResponsesViaOpenAIChatCompletions,
} from '@floway-dev/translate';
import type {
  ProtocolOperationResult,
  UpstreamModel,
} from '@floway-dev/upstream';

export const routeOpenAIResponsesTargetStage = defineBranch({
  name: 'gateway:openai-responses:route-target',
  services: service<GatewayServices>(),
  request: {
    model: required<UpstreamModel>(),
    payload: required<CanonicalOpenAIResponsesPayload>(),
  },
  shortCircuit: {
    response: required<ProtocolOperationResult<'openaiResponses'>>(),
  },
  to: {
    self: {},
    anthropicMessages: {
      request: {
        provides: {
          payload: required<AnthropicMessagesPayloadEx>(),
          anthropicBeta: required<readonly string[]>(),
        },
      },
      response: chatTranslatedResponseEdge<'openaiResponses', 'anthropicMessages'>(),
    },
    geminiGenerateContent: {
      request: {
        provides: {
          payload: required<GeminiGenerateContentPayloadEx>(),
        },
      },
      response: chatTranslatedResponseEdge<'openaiResponses', 'geminiGenerateContent'>(),
    },
    openaiChatCompletions: {
      request: {
        provides: {
          payload: required<OpenAIChatCompletionsPayloadEx>(),
        },
      },
      response: chatTranslatedResponseEdge<'openaiResponses', 'openaiChatCompletions'>(),
    },
  },
  execute: async (req, scope) => {
    const targetApi = openaiResponsesTargetPicker.pick(req.model.endpoints);
    if (targetApi === 'openaiResponses') {
      return await scope.to.self(req);
    }

    const materializedPayload = await materializeLazyTextInValue(req.payload, scope.services.fileStore);

    if (targetApi === 'anthropicMessages') {
      return await executePairwiseTranslation({
        sourceApi: 'openaiResponses',
        targetApi: 'anthropicMessages',
        model: req.model,
        payload: materializedPayload,
        scope,
        translate: (payload, options) => routeOpenAIResponsesViaAnthropicMessages({ ...payload, stream: true }, options),
        renderInputError: openaiResponsesInputError,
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
        model: req.model,
        payload: materializedPayload,
        scope,
        translate: (payload, options) => routeOpenAIResponsesViaGeminiGenerateContent({ ...payload, stream: true }, options),
        renderInputError: openaiResponsesInputError,
        callTarget: targetPayload => scope.to.geminiGenerateContent({ ...req, payload: targetPayload }),
      });
    }

    return await executePairwiseTranslation({
      sourceApi: 'openaiResponses',
      targetApi: 'openaiChatCompletions',
      model: req.model,
      payload: materializedPayload,
      scope,
      translate: (payload, options) => routeOpenAIResponsesViaOpenAIChatCompletions({ ...payload, stream: true }, options),
      renderInputError: error => openaiResponsesInputError(error),
      callTarget: targetPayload => scope.to.openaiChatCompletions({ ...req, payload: targetPayload }),
    });
  },
});
