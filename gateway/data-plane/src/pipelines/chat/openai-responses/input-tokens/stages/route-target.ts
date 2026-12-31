import {
  translationEdge,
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
} from '@floway-dev/protocols/anthropic-messages';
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

export const openaiResponsesInputTokensTargetPicker = countTokensTargetPicker('openaiResponsesTargetProtocol');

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
    anthropicMessages: translationEdge<'openaiResponsesInputTokens', 'anthropicMessagesCountTokens'>({ anthropicBeta: required<readonly string[]>() }),
    geminiGenerateContent: translationEdge<'openaiResponsesInputTokens', 'geminiGenerateContentCountTokens'>({}),
  },
  execute: async (req, scope) => {
    const targetApi = openaiResponsesInputTokensTargetPicker.pick(req.upstream.kind, req.model);

    if (targetApi === 'openaiResponses') {
      return await scope.to.self(req);
    }

    const translation = {
      model: req.model,
      scope,
      renderInputError: openaiResponsesInputError,
      invalidResponseError: invalidCountResponseError,
      encodeCount: encodeResponsesInputTokens,
    };
    if (targetApi === 'anthropicMessages') {
      return await executeTranslatedCountTokens({
        ...translation,
        targetApi: 'anthropicMessages',
        translate: options => routeOpenAIResponsesViaAnthropicMessages({ ...req.payload, stream: true }, options),
        callTarget: target => scope.to.anthropicMessages({
          ...req,
          payload: toAnthropicMessagesCountTokensPayloadShape(target),
          anthropicBeta: [],
        }),
      });
    }

    return await executeTranslatedCountTokens({
      ...translation,
      targetApi: 'geminiGenerateContent',
      translate: options => routeOpenAIResponsesViaGeminiGenerateContent({ ...req.payload, stream: true }, options),
      callTarget: target => scope.to.geminiGenerateContent({
        ...req,
        payload: target,
      }),
    });
  },
});
