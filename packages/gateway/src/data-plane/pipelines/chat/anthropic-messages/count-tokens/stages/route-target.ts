import type { GatewayServices } from '../../../../common/index.ts';
import {
  chatTranslatedResponseEdge,
  reshapeTranslatedCountTokens,
  SidecarDomain,
} from '../../../common/index.ts';
import { anthropicMessagesCountTokensTarget } from '../../lib/count-tokens.ts';
import {
  anthropicMessagesErrorBody,
  anthropicMessagesInputError,
} from '../../lib/encode-http.ts';
import { shapeAnthropicMessagesSharedPayload } from '../../lib/shape.ts';
import {
  buildWebSearchInvalidRequestError,
  prepareAnthropicMessagesWebSearchShimRequest,
  shouldRunWebSearchShim,
} from '../../lib/web-search-shim.ts';
import {
  defineBranch,
  required,
  service,
  type Result,
} from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import type { GeminiGenerateContentPayload } from '@floway-dev/protocols/gemini-generate-content';
import { routeAnthropicMessagesViaGeminiGenerateContent } from '@floway-dev/translate';
import type {
  HttpResponseHead,
  HttpTransportFailure,
  UpstreamModel,
  UpstreamOperationError,
  UpstreamProtocolResponse,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

export const routeAnthropicMessagesCountTokensTargetStage = defineBranch({
  name: 'gateway:anthropic-messages-count-tokens:route-target',
  services: service<GatewayServices>(),
  request: {
    upstream: required<UpstreamSnapshot>(),
    model: required<UpstreamModel>(),
    payload: required<AnthropicMessagesPayload>(),
    anthropicBeta: required<readonly string[]>(),
  },
  shortCircuit: {
    'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
    response: required<Result<UpstreamProtocolResponse<'anthropicMessagesCountTokens'>, UpstreamOperationError<'anthropicMessagesCountTokens'>>>(),
  },
  to: {
    self: {
      request: {
        provides: {
          payload: required<AnthropicMessagesPayload>(),
          anthropicBeta: required<readonly string[]>(),
        },
      },
    },
    geminiGenerateContent: {
      request: {
        provides: { payload: required<GeminiGenerateContentPayload>() },
      },
      response: chatTranslatedResponseEdge<'anthropicMessagesCountTokens', 'geminiGenerateContentCountTokens'>(),
    },
  },
  execute: async (req, scope) => {
    const targetApi = anthropicMessagesCountTokensTarget.pick(req.model.endpoints);

    let payload = req.payload;
    if (shouldRunWebSearchShim(targetApi, req.model.enabledFlags)) {
      const prepared = prepareAnthropicMessagesWebSearchShimRequest(payload);
      if (prepared.type === 'invalid-request') {
        return buildWebSearchInvalidRequestError(prepared.message);
      }
      if (prepared.payload !== payload) {
        payload = prepared.payload;
      }
    }

    const shaped = shapeAnthropicMessagesSharedPayload(payload, req.anthropicBeta, req.model.enabledFlags);

    if (targetApi === 'anthropicMessages') {
      return await scope.to.self({
        ...req,
        payload: shaped.payload,
        anthropicBeta: shaped.anthropicBeta,
      });
    }

    const trip = await routeAnthropicMessagesViaGeminiGenerateContent(
      { ...shaped.payload, stream: true },
      {
        sidecarCodec: scope.services.sidecarCodecFactory.codecFor(SidecarDomain.TranslatedAssistantTurn),
        fallbackModel: req.model.id,
      },
    );
    if (trip.type === 'input-error') {
      scope.services.dump?.error('gateway', req.upstream.id);
      return anthropicMessagesInputError(trip);
    }

    scope.services.dump?.setUpstreamTargetApi('geminiGenerateContent');
    const targetRes = await scope.to.geminiGenerateContent({
      ...req,
      payload: trip.target,
    });

    const reshaped = reshapeTranslatedCountTokens(targetRes, {
      translateError: trip.error,
      invalidResponseError: message => anthropicMessagesErrorBody('api_error', message),
      extractCount: decoded => decoded.totalTokens,
      encodeCount: input_tokens => ({ input_tokens }),
      dump: scope.services.dump,
    });
    return {
      ...targetRes,
      ...reshaped,
    };
  },
});
