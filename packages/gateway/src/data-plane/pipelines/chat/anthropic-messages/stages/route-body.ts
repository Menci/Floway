import type { GatewayServices } from '../../../common/index.ts';
import {
  chatTranslatedResponseEdge,
  executePairwiseTranslation,
} from '../../common/index.ts';
import { anthropicMessagesInputError } from '../lib/encode-http.ts';
import { anthropicMessagesGenerateTarget } from '../lib/shape.ts';
import {
  defineBranch,
  required,
  service,
  type Result,
} from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import type { GeminiGenerateContentPayload } from '@floway-dev/protocols/gemini-generate-content';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import {
  routeAnthropicMessagesViaGeminiGenerateContent,
  routeAnthropicMessagesViaOpenAIChatCompletions,
  routeAnthropicMessagesViaOpenAIResponses,
} from '@floway-dev/translate';
import type {
  HttpResponseHead,
  HttpTransportFailure,
  UpstreamModel,
  UpstreamOperationError,
  UpstreamProtocolResponse,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

export const routeAnthropicMessagesBodyStage = defineBranch({
  name: 'gateway:anthropic-messages:route-body',
  services: service<GatewayServices>(),
  request: {
    upstream: required<UpstreamSnapshot>(),
    model: required<UpstreamModel>(),
    payload: required<AnthropicMessagesPayload>(),
  },
  shortCircuit: {
    'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
    response: required<Result<UpstreamProtocolResponse<'anthropicMessages'>, UpstreamOperationError<'anthropicMessages'>>>(),
  },
  to: {
    self: {},
    openaiResponses: {
      request: {
        provides: {
          payload: required<CanonicalOpenAIResponsesPayload>(),
        },
      },
      response: chatTranslatedResponseEdge<'anthropicMessages', 'openaiResponses'>(),
    },
    openaiChatCompletions: {
      request: {
        provides: {
          payload: required<OpenAIChatCompletionsPayloadEx>(),
        },
      },
      response: chatTranslatedResponseEdge<'anthropicMessages', 'openaiChatCompletions'>(),
    },
    geminiGenerateContent: {
      request: {
        provides: {
          payload: required<GeminiGenerateContentPayload>(),
        },
      },
      response: chatTranslatedResponseEdge<'anthropicMessages', 'geminiGenerateContent'>(),
    },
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
