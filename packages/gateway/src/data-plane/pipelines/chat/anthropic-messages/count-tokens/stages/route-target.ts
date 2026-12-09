import { gatewayCoreSpaces } from '../../../../common/index.ts';
import {
  CHAT_ANTHROPIC_BODY_REQUEST,
  CHAT_BODY_RESPONSE,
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
import { required } from '@floway-dev/pipeline';
import { routeAnthropicMessagesViaGeminiGenerateContent } from '@floway-dev/translate';

export const routeAnthropicMessagesCountTokensTargetStage = gatewayCoreSpaces.anthropicMessagesCountTokens.stage.branch({
  name: 'gateway:anthropic-messages-count-tokens:route-target',
  request: CHAT_ANTHROPIC_BODY_REQUEST,
  shortCircuit: {
    'outbound.http.head': required,
    response: required,
  },
  to: {
    self: {
      request: {
        provides: {
          payload: required,
          anthropicBeta: required,
        },
      },
      response: {
        needs: CHAT_BODY_RESPONSE,
      },
    },
    geminiGenerateContent: {
      space: gatewayCoreSpaces.geminiGenerateContentCountTokens,
      request: {
        provides: { payload: required },
      },
      response: {
        needs: CHAT_BODY_RESPONSE,
        provides: CHAT_BODY_RESPONSE,
      },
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
