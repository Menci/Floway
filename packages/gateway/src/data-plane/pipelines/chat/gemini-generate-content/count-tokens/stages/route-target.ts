import { gatewayCoreSpaces } from '../../../../common/index.ts';
import {
  CHAT_BODY_REQUEST,
  CHAT_BODY_RESPONSE,
  reshapeTranslatedCountTokens,
  SidecarDomain,
} from '../../../common/index.ts';
import { geminiGenerateContentCountTokensTarget } from '../../lib/count-tokens.ts';
import {
  geminiGenerateContentInputError,
  geminiGenerateContentRpcErrorPayload,
} from '../../lib/encode-http.ts';
import { shapeGeminiTranslatedPayload } from '../../lib/shape.ts';
import { err, required } from '@floway-dev/pipeline';
import { routeGeminiGenerateContentViaAnthropicMessages } from '@floway-dev/translate';

export const routeGeminiGenerateContentCountTokensTargetStage = gatewayCoreSpaces.geminiGenerateContentCountTokens.stage.branch({
  name: 'gateway:gemini-generate-content-count-tokens:route-target',
  request: CHAT_BODY_REQUEST,
  shortCircuit: CHAT_BODY_RESPONSE,
  to: {
    self: {
      response: {
        needs: CHAT_BODY_RESPONSE,
      },
    },
    anthropicMessages: {
      space: gatewayCoreSpaces.anthropicMessagesCountTokens,
      request: {
        provides: {
          payload: required,
          anthropicBeta: required,
        },
      },
      response: {
        needs: CHAT_BODY_RESPONSE,
        provides: CHAT_BODY_RESPONSE,
      },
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
      return {
        response: err(geminiGenerateContentInputError(trip)),
      };
    }

    const { stream: _stream, ...anthropicBody } = trip.target;
    scope.services.dump?.setUpstreamTargetApi('anthropicMessages');
    const targetRes = await scope.to.anthropicMessages({
      ...req,
      payload: anthropicBody,
      anthropicBeta: [],
    });

    const reshaped = reshapeTranslatedCountTokens(targetRes.response, {
      translateError: trip.error,
      fallbackErrorBody: geminiGenerateContentRpcErrorPayload,
      // Anthropic emits `{ input_tokens }`; Copilot's translated count emits `{ total_tokens }`.
      extractCount: decoded => (typeof decoded.input_tokens === 'number' ? decoded.input_tokens : decoded.total_tokens),
      encodeCount: totalTokens => ({ totalTokens }),
      dump: scope.services.dump,
    });
    return {
      ...targetRes,
      response: reshaped,
    };
  },
});
