import {
  translatedResponseEdge,
  type GatewayServices,
} from '../../../common/index.ts';
import { executePairwiseTranslation } from '../../common/index.ts';
import { openaiChatCompletionsInputError } from '../lib/errors.ts';
import { openaiChatCompletionsTargetPicker } from '../lib/shape.ts';
import type { TextValue } from '@floway-dev/json-shared';
import {
  defineBranch,
  required,
  service,
} from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import type { GeminiGenerateContentPayload } from '@floway-dev/protocols/gemini-generate-content';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import {
  routeOpenAIChatCompletionsViaAnthropicMessages,
  routeOpenAIChatCompletionsViaGeminiGenerateContent,
  routeOpenAIChatCompletionsViaOpenAIChatCompletions,
  routeOpenAIChatCompletionsViaOpenAIResponses,
} from '@floway-dev/translate';
import type {
  OpenAIResponsesAction,
  ProtocolOperationResult,
  UpstreamModel,
} from '@floway-dev/upstream';

export const routeOpenAIChatCompletionsTargetStage = defineBranch({
  name: 'gateway:openai-chat-completions:route-target',
  services: service<GatewayServices>(),
  request: {
    model: required<UpstreamModel>(),
    payload: required<OpenAIChatCompletionsPayloadEx<TextValue>>(),
  },
  shortCircuit: {
    response: required<ProtocolOperationResult<'openaiChatCompletions'>>(),
  },
  to: {
    self: {
      request: {
        provides: {
          payload: required<OpenAIChatCompletionsPayloadEx<TextValue>>(),
        },
      },
      response: translatedResponseEdge<'openaiChatCompletions', 'openaiChatCompletions'>(),
    },
    anthropicMessages: {
      request: {
        provides: {
          payload: required<AnthropicMessagesPayload<TextValue>>(),
          anthropicBeta: required<readonly string[]>(),
        },
      },
      response: translatedResponseEdge<'openaiChatCompletions', 'anthropicMessages'>(),
    },
    openaiResponses: {
      request: {
        provides: {
          payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
          action: required<OpenAIResponsesAction>(),
        },
      },
      response: translatedResponseEdge<'openaiChatCompletions', 'openaiResponses'>(),
    },
    geminiGenerateContent: {
      request: {
        provides: {
          payload: required<GeminiGenerateContentPayload<TextValue>>(),
        },
      },
      response: translatedResponseEdge<'openaiChatCompletions', 'geminiGenerateContent'>(),
    },
  },
  execute: async (req, scope) => {
    const targetApi = openaiChatCompletionsTargetPicker.pick(req.model);
    if (targetApi === 'openaiChatCompletions') {
      if (!scope.services.auth.clientSettings.openaiChatCompletionsNormalizeSameProtocolReasoning.value) {
        return await scope.to.self(req);
      }
      return await executePairwiseTranslation({
        sourceApi: 'openaiChatCompletions',
        targetApi: 'openaiChatCompletions',
        model: req.model,
        payload: req.payload,
        scope,
        translate: (payload, options) => routeOpenAIChatCompletionsViaOpenAIChatCompletions(
          { ...payload, stream: true },
          options,
        ),
        renderInputError: openaiChatCompletionsInputError,
        callTarget: targetPayload => scope.to.self({ ...req, payload: targetPayload }),
      });
    }

    if (targetApi === 'anthropicMessages') {
      return await executePairwiseTranslation({
        sourceApi: 'openaiChatCompletions',
        targetApi: 'anthropicMessages',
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
        model: req.model,
        payload: req.payload,
        scope,
        translate: (payload, options) => routeOpenAIChatCompletionsViaOpenAIResponses(
          { ...payload, stream: true },
          options,
        ),
        renderInputError: openaiChatCompletionsInputError,
        callTarget: targetPayload => scope.to.openaiResponses({
          ...req,
          payload: targetPayload,
          action: 'generate',
        }),
      });
    }

    return await executePairwiseTranslation({
      sourceApi: 'openaiChatCompletions',
      targetApi: 'geminiGenerateContent',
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
