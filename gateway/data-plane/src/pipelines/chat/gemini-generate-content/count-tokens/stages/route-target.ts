import type { GatewayServices } from '../../../../common/index.ts';
import {
  chatTargetPicker,
  chatTranslatedResponseEdge,
  reshapeTranslatedCountTokens,
  sidecarCodecFactoryFor,
  SidecarDomain,
} from '../../../common/index.ts';
import {
  geminiGenerateContentInputError,
  geminiGenerateContentRpcErrorPayload,
} from '../../lib/errors.ts';
import { rewriteGeminiHostedToolsPayload } from '../../stages/run-hosted-tools/index.ts';
import {
  defineBranch,
  required,
  service,
} from '@floway-dev/pipeline';
import type { AnthropicMessagesPayloadEx } from '@floway-dev/protocols/anthropic-messages';
import type { TextValue } from '@floway-dev/protocols/common';
import type {
  GeminiGenerateContentCountTokensResult,
  GeminiGenerateContentPayloadEx,
} from '@floway-dev/protocols/gemini-generate-content';
import { routeGeminiGenerateContentViaAnthropicMessages } from '@floway-dev/translate';
import type {
  ProtocolOperationResult,
  UpstreamModel,
} from '@floway-dev/upstream';

export const geminiGenerateContentCountTokensTargetPicker = chatTargetPicker([
  'geminiGenerateContent',
  'anthropicMessages',
]);

export const routeGeminiGenerateContentCountTokensTargetStage = defineBranch({
  name: 'gateway:gemini-generate-content-count-tokens:route-target',
  services: service<GatewayServices>(),
  request: {
    model: required<UpstreamModel>(),
    payload: required<GeminiGenerateContentPayloadEx<TextValue>>(),
  },
  shortCircuit: {
    response: required<ProtocolOperationResult<'geminiGenerateContentCountTokens'>>(),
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
      response: chatTranslatedResponseEdge<'geminiGenerateContentCountTokens', 'anthropicMessagesCountTokens'>(),
    },
  },
  execute: async (req, scope) => {
    const targetApi = geminiGenerateContentCountTokensTargetPicker.pick(req.model.endpoints);

    if (targetApi === 'geminiGenerateContent') {
      return await scope.to.self(req);
    }

    const rewritten = await rewriteGeminiHostedToolsPayload(req.payload, req.model, scope);
    if (!rewritten.ok) {
      return { response: rewritten.error };
    }

    const trip = await routeGeminiGenerateContentViaAnthropicMessages(
      rewritten.payload,
      {
        sidecarCodec: sidecarCodecFactoryFor(scope.services).codecFor(SidecarDomain.TranslatedAssistantTurn),
        fallbackModel: req.model.id,
        ...(req.model.limits.max_output_tokens !== undefined
          ? { fallbackMaxOutputTokens: req.model.limits.max_output_tokens }
          : {}),
      },
    );
    if (trip.type === 'input-error') {
      return { response: geminiGenerateContentInputError(trip) };
    }

    const { stream: _stream, ...anthropicBody } = trip.target;
    const targetRes = await scope.to.anthropicMessages({
      ...req,
      payload: anthropicBody,
      anthropicBeta: [],
    });

    const reshaped = reshapeTranslatedCountTokens(targetRes, {
      targetApi: 'anthropicMessages',
      translateError: trip.error,
      fallbackErrorBody: geminiGenerateContentRpcErrorPayload,
      invalidResponseError: message => geminiGenerateContentRpcErrorPayload(502, message),
      encodeCount: (totalTokens): GeminiGenerateContentCountTokensResult => ({ totalTokens }),
    });
    return {
      ...targetRes,
      ...reshaped,
    };
  },
});
