import {
  translationEdge,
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
import {
  toOpenAIResponsesInputTokensPayloadShape,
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

export const anthropicMessagesCountTokensTargetPicker = countTokensTargetPicker('anthropicMessagesTargetProtocol');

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
    openaiResponses: translationEdge<'anthropicMessagesCountTokens', 'openaiResponsesInputTokens'>({}),
    geminiGenerateContent: translationEdge<'anthropicMessagesCountTokens', 'geminiGenerateContentCountTokens'>({}),
  },
  execute: async (req, scope) => {
    const targetApi = anthropicMessagesCountTokensTargetPicker.pick(req.upstream.kind, req.model);

    if (targetApi === 'anthropicMessages') {
      return await scope.to.self(req);
    }

    const translation = {
      model: req.model,
      scope,
      renderInputError: anthropicMessagesInputError,
      invalidResponseError: invalidCountResponseError,
      encodeCount: encodeAnthropicCountTokens,
    };
    if (targetApi === 'openaiResponses') {
      return await executeTranslatedCountTokens({
        ...translation,
        targetApi: 'openaiResponses',
        translate: options => routeAnthropicMessagesViaOpenAIResponses({ ...req.payload, stream: true }, options),
        callTarget: target => scope.to.openaiResponses({
          ...req,
          payload: toOpenAIResponsesInputTokensPayloadShape(target),
        }),
      });
    }

    return await executeTranslatedCountTokens({
      ...translation,
      targetApi: 'geminiGenerateContent',
      translate: options => routeAnthropicMessagesViaGeminiGenerateContent({ ...req.payload, stream: true }, options),
      callTarget: target => scope.to.geminiGenerateContent({
        ...req,
        payload: target,
      }),
    });
  },
});
