import type { GatewayServices } from '../../../../common/index.ts';
import {
  chatTargetPicker,
  chatTranslatedResponseEdge,
  reshapeTranslatedCountTokens,
  sidecarCodecFactoryFor,
  SidecarDomain,
} from '../../../common/index.ts';
import {
  anthropicMessagesErrorBody,
  anthropicMessagesInputError,
} from '../../lib/encode-http.ts';
import {
  defineBranch,
  required,
  service,
} from '@floway-dev/pipeline';
import type {
  AnthropicMessagesCountTokensResultEx,
  AnthropicMessagesPayloadEx,
} from '@floway-dev/protocols/anthropic-messages';
import type { GeminiGenerateContentPayloadEx } from '@floway-dev/protocols/gemini-generate-content';
import { routeAnthropicMessagesViaGeminiGenerateContent } from '@floway-dev/translate';
import type {
  ProtocolOperationResult,
  UpstreamModel,
} from '@floway-dev/upstream';

export const anthropicMessagesCountTokensTargetPicker = chatTargetPicker([
  'anthropicMessages',
  'geminiGenerateContent',
]);

export const routeAnthropicMessagesCountTokensTargetStage = defineBranch({
  name: 'gateway:anthropic-messages-count-tokens:route-target',
  services: service<GatewayServices>(),
  request: {
    model: required<UpstreamModel>(),
    payload: required<AnthropicMessagesPayloadEx>(),
  },
  shortCircuit: {
    response: required<ProtocolOperationResult<'anthropicMessagesCountTokens'>>(),
  },
  to: {
    self: {},
    geminiGenerateContent: {
      request: {
        provides: { payload: required<GeminiGenerateContentPayloadEx>() },
      },
      response: chatTranslatedResponseEdge<'anthropicMessagesCountTokens', 'geminiGenerateContentCountTokens'>(),
    },
  },
  execute: async (req, scope) => {
    const targetApi = anthropicMessagesCountTokensTargetPicker.pick(req.model.endpoints);

    if (targetApi === 'anthropicMessages') {
      return await scope.to.self(req);
    }

    const trip = await routeAnthropicMessagesViaGeminiGenerateContent(
      { ...req.payload, stream: true },
      {
        sidecarCodec: sidecarCodecFactoryFor(scope.services).codecFor(SidecarDomain.TranslatedAssistantTurn),
        fallbackModel: req.model.id,
      },
    );
    if (trip.type === 'input-error') {
      return anthropicMessagesInputError(trip);
    }

    const targetRes = await scope.to.geminiGenerateContent({
      ...req,
      payload: trip.target,
    });

    const reshaped = reshapeTranslatedCountTokens(targetRes, {
      targetApi: 'geminiGenerateContent',
      translateError: trip.error,
      invalidResponseError: message => anthropicMessagesErrorBody('api_error', message),
      extractCount: decoded => decoded.totalTokens,
      encodeCount: (input_tokens): AnthropicMessagesCountTokensResultEx => ({ input_tokens }),
    });
    return {
      ...targetRes,
      ...reshaped,
    };
  },
});
