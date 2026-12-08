import { gatewayCoreSpaces } from '../../../../common/index.ts';
import {
  reshapeTranslatedCountTokens,
  SidecarDomain,
} from '../../../common/index.ts';
import {
  COUNT_TOKENS_TARGET_REQUEST,
  COUNT_TOKENS_TARGET_RESPONSE,
  geminiGenerateContentCountTokensTarget,
} from '../../lib/count-tokens.ts';
import {
  geminiGenerateContentInputError,
  geminiGenerateContentRpcErrorPayload,
} from '../../lib/encode-http.ts';
import { shapeGeminiTranslatedPayload } from '../../lib/shape.ts';
import { err, required } from '@floway-dev/pipeline';
import { routeGeminiGenerateContentViaAnthropicMessages } from '@floway-dev/translate';

export const routeGeminiGenerateContentCountTokensTargetStage = gatewayCoreSpaces.geminiGenerateContentCountTokens.stage.branch({
  name: 'gateway:gemini-generate-content-count-tokens:route-target',
  request: COUNT_TOKENS_TARGET_REQUEST,
  shortCircuit: COUNT_TOKENS_TARGET_RESPONSE,
  to: {
    self: {
      response: {
        needs: COUNT_TOKENS_TARGET_RESPONSE,
      },
    },
    anthropicMessages: {
      space: gatewayCoreSpaces.anthropicMessagesCountTokens,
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
    const targetApi = geminiGenerateContentCountTokensTarget.pick(req.model.endpoints);

    if (targetApi === 'geminiGenerateContent') {
      return await scope.to.self(req);
    }

    const cleaned = shapeGeminiTranslatedPayload(req.payload);
    const trip = await routeGeminiGenerateContentViaAnthropicMessages(
      { ...cleaned, model: req.model.id },
      {
        sidecarCodec: scope.services.sidecarCodecFactory.codecFor(SidecarDomain.TranslatedAssistantTurn),
        ...(req.model.limits.max_output_tokens !== undefined
          ? { fallbackMaxOutputTokens: req.model.limits.max_output_tokens }
          : {}),
      },
    );
    if (trip.type === 'input-error') {
      scope.services.dump?.error('gateway', req.candidate.upstream.id);
      return {
        'http.head': null,
        response: err(geminiGenerateContentInputError(trip)),
      };
    }

    const { stream: _stream, ...anthropicBody } = trip.target;
    scope.services.dump?.setUpstreamTargetApi('anthropicMessages');
    const targetRes = await scope.to.anthropicMessages({
      ...req,
      payload: { body: anthropicBody, anthropicBeta: [] },
    });

    const reshaped = reshapeTranslatedCountTokens<
      'geminiGenerateContentCountTokens',
      'anthropicMessagesCountTokens'
    >(targetRes, {
      translateError: trip.error,
      fallbackErrorBody: geminiGenerateContentRpcErrorPayload,
      // Anthropic emits `{ input_tokens }`; Copilot's translated count emits `{ total_tokens }`.
      extractCount: decoded => (typeof decoded.input_tokens === 'number' ? decoded.input_tokens : decoded.total_tokens),
      encodeCount: totalTokens => ({ totalTokens }),
      dump: scope.services.dump,
    });
    return {
      ...targetRes,
      'http.head': reshaped['http.head'],
      response: reshaped.response,
    };
  },
});
