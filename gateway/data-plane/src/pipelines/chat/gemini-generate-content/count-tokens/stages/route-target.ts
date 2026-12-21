import {
  translatedResponseEdge,
  type GatewayServices,
} from '../../../../common/index.ts';
import { geminiRpcErrorPayload } from '../../../../common/lib/gemini-errors.ts';
import {
  chatTargetPicker,
  reshapeTranslatedCountTokens,
  sidecarCodecFactoryFor,
  SidecarDomain,
} from '../../../common/index.ts';
import { geminiGenerateContentInputError } from '../../lib/errors.ts';
import { rewriteGeminiGenerateContentHostedToolsPayload } from '../../stages/run-hosted-tools/index.ts';
import type { TextValue } from '@floway-dev/json-shared';
import {
  defineBranch,
  required,
  service,
} from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import type {
  GeminiGenerateContentCountTokensResult,
  GeminiGenerateContentPayload,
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
    payload: required<GeminiGenerateContentPayload<TextValue>>(),
  },
  shortCircuit: {
    response: required<ProtocolOperationResult<'geminiGenerateContentCountTokens'>>(),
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
      response: translatedResponseEdge<'geminiGenerateContentCountTokens', 'anthropicMessagesCountTokens'>(),
    },
  },
  execute: async (req, scope) => {
    const targetApi = geminiGenerateContentCountTokensTargetPicker.pick(req.model.endpoints);

    if (targetApi === 'geminiGenerateContent') {
      return await scope.to.self(req);
    }

    const rewritten = await rewriteGeminiGenerateContentHostedToolsPayload(req.payload, req.model, targetApi, scope.services);
    if (!rewritten.ok) {
      return { response: rewritten };
    }

    const trip = await routeGeminiGenerateContentViaAnthropicMessages(
      rewritten.value,
      {
        sidecarCodec: sidecarCodecFactoryFor(scope.services.auth).codecFor(SidecarDomain.TranslatedAssistantTurn),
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
      fallbackErrorBody: geminiRpcErrorPayload,
      invalidResponseError: message => geminiRpcErrorPayload(502, message),
      encodeCount: (totalTokens): GeminiGenerateContentCountTokensResult => ({ totalTokens }),
    });
    return {
      ...targetRes,
      ...reshaped,
    };
  },
});
