import type { GatewayServices } from '../../../common/index.ts';
import {
  chatTranslatedOpenAIResponsesEdge,
  chatTranslatedResponseEdge,
  executePairwiseTranslation,
} from '../../common/index.ts';
import { openaiChatCompletionsInputError } from '../lib/errors.ts';
import { openaiChatCompletionsTargetPicker } from '../lib/shape.ts';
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
  routeOpenAIChatCompletionsViaAnthropicMessages,
  routeOpenAIChatCompletionsViaGeminiGenerateContent,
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
    self: {},
    anthropicMessages: {
      request: {
        provides: {
          payload: required<AnthropicMessagesPayloadEx<TextValue>>(),
          anthropicBeta: required<readonly string[]>(),
        },
      },
      response: chatTranslatedResponseEdge<'openaiChatCompletions', 'anthropicMessages'>(),
    },
    openaiResponses: {
      request: {
        provides: {
          payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
          action: required<OpenAIResponsesAction>(),
        },
      },
      response: chatTranslatedOpenAIResponsesEdge<'openaiChatCompletions'>(),
    },
    geminiGenerateContent: {
      request: {
        provides: {
          payload: required<GeminiGenerateContentPayloadEx<TextValue>>(),
        },
      },
      response: chatTranslatedResponseEdge<'openaiChatCompletions', 'geminiGenerateContent'>(),
    },
  },
  execute: async (req, scope) => {
    const targetApi = openaiChatCompletionsTargetPicker.pick(req.model.endpoints);
    if (targetApi === 'openaiChatCompletions') {
      return await scope.to.self(req);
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
        callTarget: async targetPayload => {
          const { 'openaiResponses.stateful.linkTarget': _discarded, ...res } = await scope.to.openaiResponses({
            ...req,
            payload: targetPayload,
            action: 'generate',
          });
          return res;
        },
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
