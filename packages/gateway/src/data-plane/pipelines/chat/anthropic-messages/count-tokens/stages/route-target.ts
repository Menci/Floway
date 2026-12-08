import { gatewayCoreSpaces } from '../../../../common/index.ts';
import {
  reshapeTranslatedCountTokens,
  SidecarDomain,
} from '../../../common/index.ts';
import {
  anthropicMessagesCountTokensTarget,
  COUNT_TOKENS_TARGET_REQUEST,
  COUNT_TOKENS_TARGET_RESPONSE,
} from '../../lib/count-tokens.ts';
import { anthropicMessagesInputError } from '../../lib/encode-http.ts';
import { shapeAnthropicMessagesSharedPayload } from '../../lib/shape.ts';
import {
  buildWebSearchInvalidRequestError,
  prepareAnthropicMessagesWebSearchShimRequest,
  shouldRunWebSearchShim,
} from '../../lib/web-search-shim.ts';
import { err, required } from '@floway-dev/pipeline';
import { routeAnthropicMessagesViaGeminiGenerateContent } from '@floway-dev/translate';

export const routeAnthropicMessagesCountTokensTargetStage = gatewayCoreSpaces.anthropicMessagesCountTokens.stage.branch({
  name: 'gateway:anthropic-messages-count-tokens:route-target',
  request: COUNT_TOKENS_TARGET_REQUEST,
  shortCircuit: COUNT_TOKENS_TARGET_RESPONSE,
  to: {
    self: {
      request: {
        provides: { payload: required },
      },
      response: {
        needs: COUNT_TOKENS_TARGET_RESPONSE,
      },
    },
    geminiGenerateContent: {
      space: gatewayCoreSpaces.geminiGenerateContentCountTokens,
      request: {
        provides: { payload: required },
      },
      response: {
        needs: COUNT_TOKENS_TARGET_RESPONSE,
        provides: COUNT_TOKENS_TARGET_RESPONSE,
      },
    },
  },
  execute: async (req, scope) => {
    const targetApi = anthropicMessagesCountTokensTarget.pick(req.model.endpoints);

    let payload = req.payload;
    if (shouldRunWebSearchShim(targetApi, req.model.enabledFlags)) {
      const prepared = prepareAnthropicMessagesWebSearchShimRequest(payload.body);
      if (prepared.type === 'invalid-request') {
        return {
          'http.head': null,
          response: err(buildWebSearchInvalidRequestError(prepared.message)),
        };
      }
      if (prepared.payload !== payload.body) {
        payload = { ...payload, body: prepared.payload };
      }
    }

    payload = shapeAnthropicMessagesSharedPayload(payload, req.model.id, req.model.enabledFlags);

    if (targetApi === 'anthropicMessages') {
      return await scope.to.self({ ...req, payload });
    }

    const trip = await routeAnthropicMessagesViaGeminiGenerateContent(
      { ...payload.body, stream: true },
      { sidecarCodec: scope.services.sidecarCodecFactory.codecFor(SidecarDomain.TranslatedAssistantTurn) },
    );
    if (trip.type === 'input-error') {
      scope.services.dump?.error('gateway', req.candidate.upstream.id);
      return {
        'http.head': null,
        response: err(anthropicMessagesInputError(trip)),
      };
    }

    const { model: _targetModel, ...geminiPayload } = trip.target;
    scope.services.dump?.setUpstreamTargetApi('geminiGenerateContent');
    const targetRes = await scope.to.geminiGenerateContent({
      ...req,
      payload: geminiPayload,
    });

    const reshaped = reshapeTranslatedCountTokens<
      'anthropicMessagesCountTokens',
      'geminiGenerateContentCountTokens'
    >(targetRes, {
      translateError: trip.error,
      extractCount: decoded => decoded.totalTokens,
      encodeCount: input_tokens => ({ input_tokens }),
      dump: scope.services.dump,
    });
    return {
      ...targetRes,
      'http.head': reshaped['http.head'],
      response: reshaped.response,
    };
  },
});
