import type { GatewayServices } from '../../../common/index.ts';
import {
  chatTranslatedResponseEdge,
  executePairwiseTranslation,
} from '../../common/index.ts';
import { openaiResponsesInputError } from '../lib/encode-http.ts';
import { openaiResponsesTargetPicker } from '../lib/shape.ts';
import {
  defineBranch,
  required,
  service,
  type Result,
} from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import {
  routeOpenAIResponsesViaAnthropicMessages,
  routeOpenAIResponsesViaGeminiGenerateContent,
  routeOpenAIResponsesViaOpenAIChatCompletions,
} from '@floway-dev/translate';
import type {
  HttpResponseHead,
  HttpTransportFailure,
  UpstreamModel,
  ProtocolOperationError,
  ProtocolOpMap,
  ProtocolResponse,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

export const routeOpenAIResponsesTargetStage = defineBranch({
  name: 'gateway:openai-responses:route-target',
  services: service<GatewayServices>(),
  request: {
    upstream: required<UpstreamSnapshot>(),
    model: required<UpstreamModel>(),
    payload: required<CanonicalOpenAIResponsesPayload>(),
  },
  shortCircuit: {
    'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
    response: required<Result<ProtocolResponse<'openaiResponses'>, ProtocolOperationError<'openaiResponses'>>>(),
  },
  to: {
    self: {},
    anthropicMessages: {
      request: {
        provides: {
          payload: required<ProtocolOpMap['anthropicMessages']['request']['payload']>(),
          anthropicBeta: required<ProtocolOpMap['anthropicMessages']['request']['anthropicBeta']>(),
        },
      },
      response: chatTranslatedResponseEdge<'openaiResponses', 'anthropicMessages'>(),
    },
    geminiGenerateContent: {
      request: {
        provides: {
          payload: required<ProtocolOpMap['geminiGenerateContent']['request']['payload']>(),
        },
      },
      response: chatTranslatedResponseEdge<'openaiResponses', 'geminiGenerateContent'>(),
    },
    openaiChatCompletions: {
      request: {
        provides: {
          payload: required<ProtocolOpMap['openaiChatCompletions']['request']['payload']>(),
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

    if (targetApi === 'anthropicMessages') {
      return await executePairwiseTranslation({
        sourceApi: 'openaiResponses',
        targetApi: 'anthropicMessages',
        upstream: req.upstream,
        model: req.model,
        payload: req.payload,
        scope,
        translate: (payload, options) => routeOpenAIResponsesViaAnthropicMessages({ ...payload, stream: true }, options),
        renderInputError: error => openaiResponsesInputError(error),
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
        upstream: req.upstream,
        model: req.model,
        payload: req.payload,
        scope,
        translate: (payload, options) => routeOpenAIResponsesViaGeminiGenerateContent({ ...payload, stream: true }, options),
        renderInputError: error => openaiResponsesInputError(error),
        callTarget: targetPayload => scope.to.geminiGenerateContent({ ...req, payload: targetPayload }),
      });
    }

    return await executePairwiseTranslation({
      sourceApi: 'openaiResponses',
      targetApi: 'openaiChatCompletions',
      upstream: req.upstream,
      model: req.model,
      payload: req.payload,
      scope,
      translate: (payload, options) => routeOpenAIResponsesViaOpenAIChatCompletions({ ...payload, stream: true }, options),
      renderInputError: error => openaiResponsesInputError(error),
      callTarget: targetPayload => scope.to.openaiChatCompletions({ ...req, payload: targetPayload }),
    });
  },
});
