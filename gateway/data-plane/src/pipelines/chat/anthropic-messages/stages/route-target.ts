import type { GatewayServices } from '../../../common/index.ts';
import {
  chatTranslatedOpenAIResponsesEdge,
  chatTranslatedResponseEdge,
  executePairwiseTranslation,
} from '../../common/index.ts';
import { anthropicMessagesInputError } from '../lib/errors.ts';
import { anthropicMessagesGenerateTargetPicker } from '../lib/shape.ts';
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
  routeAnthropicMessagesViaGeminiGenerateContent,
  routeAnthropicMessagesViaOpenAIChatCompletions,
  routeAnthropicMessagesViaOpenAIResponses,
} from '@floway-dev/translate';
import type {
  OpenAIResponsesAction,
  ProtocolOperationResult,
  UpstreamModel,
} from '@floway-dev/upstream';

export const routeAnthropicMessagesTargetStage = defineBranch({
  name: 'gateway:anthropic-messages:route-target',
  services: service<GatewayServices>(),
  request: {
    model: required<UpstreamModel>(),
    payload: required<AnthropicMessagesPayloadEx<TextValue>>(),
  },
  shortCircuit: {
    response: required<ProtocolOperationResult<'anthropicMessages'>>(),
  },
  to: {
    self: {},
    openaiResponses: {
      request: {
        provides: {
          payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
          action: required<OpenAIResponsesAction>(),
        },
      },
      response: chatTranslatedOpenAIResponsesEdge<'anthropicMessages'>(),
    },
    openaiChatCompletions: {
      request: {
        provides: {
          payload: required<OpenAIChatCompletionsPayloadEx<TextValue>>(),
        },
      },
      response: chatTranslatedResponseEdge<'anthropicMessages', 'openaiChatCompletions'>(),
    },
    geminiGenerateContent: {
      request: {
        provides: {
          payload: required<GeminiGenerateContentPayloadEx<TextValue>>(),
        },
      },
      response: chatTranslatedResponseEdge<'anthropicMessages', 'geminiGenerateContent'>(),
    },
  },
  execute: async (req, scope) => {
    const targetApi = anthropicMessagesGenerateTargetPicker.pick(req.model.endpoints);
    if (targetApi === 'anthropicMessages') {
      return await scope.to.self(req);
    }

    if (targetApi === 'openaiResponses') {
      return await executePairwiseTranslation({
        sourceApi: 'anthropicMessages',
        targetApi: 'openaiResponses',
        model: req.model,
        payload: req.payload,
        scope,
        translate: (payload, options) => routeAnthropicMessagesViaOpenAIResponses(
          { ...payload, stream: true },
          options,
        ),
        renderInputError: anthropicMessagesInputError,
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

    if (targetApi === 'openaiChatCompletions') {
      return await executePairwiseTranslation({
        sourceApi: 'anthropicMessages',
        targetApi: 'openaiChatCompletions',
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
