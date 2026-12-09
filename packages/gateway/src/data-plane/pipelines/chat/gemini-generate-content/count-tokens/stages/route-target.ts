import type { GatewayServices } from '../../../../common/index.ts';
import {
  chatTranslatedResponseEdge,
  reshapeTranslatedCountTokens,
  SidecarDomain,
} from '../../../common/index.ts';
import { geminiGenerateContentCountTokensTarget } from '../../lib/count-tokens.ts';
import {
  geminiGenerateContentInputError,
  geminiGenerateContentRpcErrorPayload,
} from '../../lib/encode-http.ts';
import { shapeGeminiTranslatedPayload } from '../../lib/shape.ts';
import {
  defineBranch,
  required,
  service,
  type Result,
} from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import type { GeminiGenerateContentPayload } from '@floway-dev/protocols/gemini-generate-content';
import { routeGeminiGenerateContentViaAnthropicMessages } from '@floway-dev/translate';
import type {
  HttpResponseHead,
  HttpTransportFailure,
  UpstreamModel,
  UpstreamOperationError,
  UpstreamProtocolResponse,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

export const routeGeminiGenerateContentCountTokensTargetStage = defineBranch({
  name: 'gateway:gemini-generate-content-count-tokens:route-target',
  services: service<GatewayServices>(),
  request: {
    upstream: required<UpstreamSnapshot>(),
    model: required<UpstreamModel>(),
    payload: required<GeminiGenerateContentPayload>(),
  },
  shortCircuit: {
    'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
    response: required<Result<UpstreamProtocolResponse<'geminiGenerateContentCountTokens'>, UpstreamOperationError<'geminiGenerateContentCountTokens'>>>(),
  },
  to: {
    self: {},
    anthropicMessages: {
      request: {
        provides: {
          payload: required<AnthropicMessagesPayload>(),
          anthropicBeta: required<readonly string[]>(),
        },
      },
      response: chatTranslatedResponseEdge<'geminiGenerateContentCountTokens', 'anthropicMessagesCountTokens'>(),
    },
  },
  execute: async (req, scope) => {
    const targetApi = geminiGenerateContentCountTokensTarget.pick(req.model.endpoints);

    if (targetApi === 'geminiGenerateContent') {
      return await scope.to.self(req);
    }

    const cleaned = shapeGeminiTranslatedPayload(req.payload);
    const trip = await routeGeminiGenerateContentViaAnthropicMessages(
      cleaned,
      {
        sidecarCodec: scope.services.sidecarCodecFactory.codecFor(SidecarDomain.TranslatedAssistantTurn),
        fallbackModel: req.model.id,
        ...(req.model.limits.max_output_tokens !== undefined
          ? { fallbackMaxOutputTokens: req.model.limits.max_output_tokens }
          : {}),
      },
    );
    if (trip.type === 'input-error') {
      scope.services.dump?.error('gateway', req.upstream.id);
      return geminiGenerateContentInputError(trip);
    }

    const { stream: _stream, ...anthropicBody } = trip.target;
    scope.services.dump?.setUpstreamTargetApi('anthropicMessages');
    const targetRes = await scope.to.anthropicMessages({
      ...req,
      payload: anthropicBody,
      anthropicBeta: [],
    });

    const reshaped = reshapeTranslatedCountTokens(targetRes, {
      translateError: trip.error,
      fallbackErrorBody: geminiGenerateContentRpcErrorPayload,
      invalidResponseError: message => geminiGenerateContentRpcErrorPayload(502, message),
      // Anthropic emits `{ input_tokens }`; Copilot's translated count emits `{ total_tokens }`.
      extractCount: decoded => (typeof decoded.input_tokens === 'number' ? decoded.input_tokens : decoded.total_tokens),
      encodeCount: totalTokens => ({ totalTokens }),
      dump: scope.services.dump,
    });
    return {
      ...targetRes,
      ...reshaped,
    };
  },
});
