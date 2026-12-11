import type { GatewayServices } from '../../../common/index.ts';
import {
  chatTranslatedResponseEdge,
  executePairwiseTranslation,
} from '../../common/index.ts';
import { geminiGenerateContentInputError } from '../lib/encode-http.ts';
import { geminiGenerateContentGenerateTargetPicker } from '../lib/shape.ts';
import {
  defineBranch,
  required,
  service,
  type Result,
} from '@floway-dev/pipeline';
import type { AnthropicMessagesPayloadEx } from '@floway-dev/protocols/anthropic-messages';
import type { GeminiGenerateContentPayloadEx } from '@floway-dev/protocols/gemini-generate-content';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import {
  routeGeminiGenerateContentViaAnthropicMessages,
  routeGeminiGenerateContentViaOpenAIChatCompletions,
  routeGeminiGenerateContentViaOpenAIResponses,
} from '@floway-dev/translate';
import type {
  HttpResponseHead,
  HttpTransportFailure,
  UpstreamModel,
  ProtocolOperationError,
  ProtocolResponse,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

export const routeGeminiGenerateContentTargetStage = defineBranch({
  name: 'gateway:gemini-generate-content:route-target',
  services: service<GatewayServices>(),
  request: {
    upstream: required<UpstreamSnapshot>(),
    model: required<UpstreamModel>(),
    payload: required<GeminiGenerateContentPayloadEx>(),
  },
  shortCircuit: {
    'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
    response: required<Result<ProtocolResponse<'geminiGenerateContent'>, ProtocolOperationError<'geminiGenerateContent'>>>(),
  },
  to: {
    self: {},
    openaiChatCompletions: {
      request: {
        provides: {
          payload: required<OpenAIChatCompletionsPayloadEx>(),
        },
      },
      response: chatTranslatedResponseEdge<'geminiGenerateContent', 'openaiChatCompletions'>(),
    },
    anthropicMessages: {
      request: {
        provides: {
          payload: required<AnthropicMessagesPayloadEx>(),
          anthropicBeta: required<readonly string[]>(),
        },
      },
      response: chatTranslatedResponseEdge<'geminiGenerateContent', 'anthropicMessages'>(),
    },
    openaiResponses: {
      request: {
        provides: {
          payload: required<CanonicalOpenAIResponsesPayload>(),
        },
      },
      response: chatTranslatedResponseEdge<'geminiGenerateContent', 'openaiResponses'>(),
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
