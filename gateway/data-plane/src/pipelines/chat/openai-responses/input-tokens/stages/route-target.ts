import {
  translatedResponseEdge,
  type GatewayServices,
} from '../../../../common/index.ts';
import {
  countTokensTargetPicker,
  executeTranslatedCountTokens,
} from '../../../common/index.ts';
import {
  openaiResponsesInputError,
  openaiResponsesInputErrorBody,
} from '../../lib/errors.ts';
import type { TextValue } from '@floway-dev/json-shared';
import {
  defineBranch,
  required,
  service,
} from '@floway-dev/pipeline';
import {
  toAnthropicMessagesCountTokensPayloadShape,
  type AnthropicMessagesPayload,
} from '@floway-dev/protocols/anthropic-messages';
import type { GeminiGenerateContentPayload } from '@floway-dev/protocols/gemini-generate-content';
import type {
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesInputTokensResult,
} from '@floway-dev/protocols/openai-responses';
import {
  routeOpenAIResponsesViaAnthropicMessages,
  routeOpenAIResponsesViaGeminiGenerateContent,
} from '@floway-dev/translate';
import type {
  ProtocolOperationResult,
  UpstreamModel,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

export const openaiResponsesInputTokensTargetPicker = countTokensTargetPicker([
  'openaiResponses',
  'anthropicMessages',
  'geminiGenerateContent',
], 'openaiResponsesTargetProtocol');

const invalidCountResponseError = (message: string) =>
  openaiResponsesInputErrorBody({ message, param: null, errorType: 'server_error' });

const encodeResponsesInputTokens = (input_tokens: number): OpenAIResponsesInputTokensResult => ({
  object: 'response.input_tokens',
  input_tokens,
});

export const routeOpenAIResponsesInputTokensTargetStage = defineBranch({
  name: 'gateway:openai-responses-input-tokens:route-target',
  services: service<GatewayServices>(),
  request: {
    upstream: required<UpstreamSnapshot>(),
    model: required<UpstreamModel>(),
    payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
  },
  shortCircuit: {
    response: required<ProtocolOperationResult<'openaiResponsesInputTokens'>>(),
  },
  to: {
    self: {},
    anthropicMessages: {
      request: {
        provides: {
          payload: required<AnthropicMessagesPayload<TextValue>>(),
          anthropicBeta: required<readonly string[]>(),
        },
      },
      response: translatedResponseEdge<'openaiResponsesInputTokens', 'anthropicMessagesCountTokens'>(),
    },
    geminiGenerateContent: {
      request: {
        provides: {
          payload: required<GeminiGenerateContentPayload<TextValue>>(),
        },
      },
      response: translatedResponseEdge<'openaiResponsesInputTokens', 'geminiGenerateContentCountTokens'>(),
    },
  },
  execute: async (req, scope) => {
    const targetApi = openaiResponsesInputTokensTargetPicker.pick(req.upstream.kind, req.model);

    if (targetApi === 'openaiResponses') {
      return await scope.to.self(req);
    }

    if (targetApi === 'anthropicMessages') {
      return await executeTranslatedCountTokens({
        targetApi: 'anthropicMessages',
        model: req.model,
        scope,
        translate: options => routeOpenAIResponsesViaAnthropicMessages({ ...req.payload, stream: true }, options),
        renderInputError: openaiResponsesInputError,
        callTarget: async target => await scope.to.anthropicMessages({
          ...req,
          payload: toAnthropicMessagesCountTokensPayloadShape(target),
          anthropicBeta: [],
        }),
        invalidResponseError: invalidCountResponseError,
        encodeCount: encodeResponsesInputTokens,
      });
    }

    return await executeTranslatedCountTokens({
      targetApi: 'geminiGenerateContent',
      model: req.model,
      scope,
      translate: options => routeOpenAIResponsesViaGeminiGenerateContent({ ...req.payload, stream: true }, options),
      renderInputError: openaiResponsesInputError,
      callTarget: async target => await scope.to.geminiGenerateContent({
        ...req,
        payload: target,
      }),
      invalidResponseError: invalidCountResponseError,
      encodeCount: encodeResponsesInputTokens,
    });
  },
});
