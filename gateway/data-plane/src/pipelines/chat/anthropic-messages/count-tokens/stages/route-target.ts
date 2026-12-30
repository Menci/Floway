import {
  translatedResponseEdge,
  type GatewayServices,
} from '../../../../common/index.ts';
import {
  countTokensTargetPicker,
  executeTranslatedCountTokens,
} from '../../../common/index.ts';
import {
  anthropicMessagesErrorBody,
  anthropicMessagesInputError,
} from '../../lib/errors.ts';
import type { TextValue } from '@floway-dev/json-shared';
import {
  defineBranch,
  required,
  service,
} from '@floway-dev/pipeline';
import type {
  AnthropicMessagesCountTokensResultEx,
  AnthropicMessagesPayload,
} from '@floway-dev/protocols/anthropic-messages';
import type { GeminiGenerateContentPayload } from '@floway-dev/protocols/gemini-generate-content';
import {
  toOpenAIResponsesInputTokensPayloadShape,
  type CanonicalOpenAIResponsesPayload,
} from '@floway-dev/protocols/openai-responses';
import {
  routeAnthropicMessagesViaGeminiGenerateContent,
  routeAnthropicMessagesViaOpenAIResponses,
} from '@floway-dev/translate';
import type {
  ProtocolOperationResult,
  UpstreamModel,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

export const anthropicMessagesCountTokensTargetPicker = countTokensTargetPicker([
  'anthropicMessages',
  'openaiResponses',
  'geminiGenerateContent',
], 'anthropicMessagesTargetProtocol');

const invalidCountResponseError = (message: string) =>
  anthropicMessagesErrorBody('api_error', message);

const encodeAnthropicCountTokens = (input_tokens: number): AnthropicMessagesCountTokensResultEx => ({
  input_tokens,
});

export const routeAnthropicMessagesCountTokensTargetStage = defineBranch({
  name: 'gateway:anthropic-messages-count-tokens:route-target',
  services: service<GatewayServices>(),
  request: {
    upstream: required<UpstreamSnapshot>(),
    model: required<UpstreamModel>(),
    payload: required<AnthropicMessagesPayload<TextValue>>(),
  },
  shortCircuit: {
    response: required<ProtocolOperationResult<'anthropicMessagesCountTokens'>>(),
  },
  to: {
    self: {},
    openaiResponses: {
      request: {
        provides: { payload: required<CanonicalOpenAIResponsesPayload<TextValue>>() },
      },
      response: translatedResponseEdge<'anthropicMessagesCountTokens', 'openaiResponsesInputTokens'>(),
    },
    geminiGenerateContent: {
      request: {
        provides: { payload: required<GeminiGenerateContentPayload<TextValue>>() },
      },
      response: translatedResponseEdge<'anthropicMessagesCountTokens', 'geminiGenerateContentCountTokens'>(),
    },
  },
  execute: async (req, scope) => {
    const targetApi = anthropicMessagesCountTokensTargetPicker.pick(req.upstream.kind, req.model);

    if (targetApi === 'anthropicMessages') {
      return await scope.to.self(req);
    }

    if (targetApi === 'openaiResponses') {
      return await executeTranslatedCountTokens({
        targetApi: 'openaiResponses',
        model: req.model,
        scope,
        translate: options => routeAnthropicMessagesViaOpenAIResponses({ ...req.payload, stream: true }, options),
        renderInputError: anthropicMessagesInputError,
        callTarget: async target => await scope.to.openaiResponses({
          ...req,
          payload: toOpenAIResponsesInputTokensPayloadShape(target),
        }),
        invalidResponseError: invalidCountResponseError,
        encodeCount: encodeAnthropicCountTokens,
      });
    }

    return await executeTranslatedCountTokens({
      targetApi: 'geminiGenerateContent',
      model: req.model,
      scope,
      translate: options => routeAnthropicMessagesViaGeminiGenerateContent({ ...req.payload, stream: true }, options),
      renderInputError: anthropicMessagesInputError,
      callTarget: async target => await scope.to.geminiGenerateContent({
        ...req,
        payload: target,
      }),
      invalidResponseError: invalidCountResponseError,
      encodeCount: encodeAnthropicCountTokens,
    });
  },
});
