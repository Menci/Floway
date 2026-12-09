import { CONTEXT_1M_BETA } from '../../../../../model-selection.ts';
import { rawModelFor } from '../../../../../models.ts';
import { dispatchCopilotHttp } from '../../../../common/lib/dispatch.ts';
import { deriveAnthropicCountTokensHeaders } from '../../lib/headers.ts';
import { compressAnthropicInlineImages } from '../../lib/payload.ts';
import { required } from '@floway-dev/pipeline';
import {
  UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
  upstreamOpSpace,
} from '@floway-dev/upstream';

export const copilotAnthropicMessagesCountTokensDispatchRequestStage = upstreamOpSpace('anthropicMessagesCountTokens').stage.step({
  name: 'copilot:anthropic-messages-count-tokens:dispatch-request',
  request: {
    needs: UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
    provides: {
      'http.url': required,
      'http.method': required,
      'http.headers': required,
      'http.body': required,
    },
  },
  response: {
    needs: { response: required },
    provides: { response: required },
  },
  shortCircuit: {
    response: required,
  },
  execute: async (req, scope) => {
    const rawModel = rawModelFor(req.model, 'anthropicMessages', {
      context1m: req.anthropicBeta.includes(CONTEXT_1M_BETA),
      reasoningEffort: req.payload.output_config?.effort ?? undefined,
    });

    const wireBody = await compressAnthropicInlineImages(
      req.payload,
      req.model.upstreamModelId,
      scope.services.imageProcessor,
    );
    const extraHeaders = deriveAnthropicCountTokensHeaders(wireBody, req.anthropicBeta);

    return await dispatchCopilotHttp({
      req,
      path: '/v1/messages/count_tokens',
      body: { kind: 'json', value: { ...wireBody, model: rawModel.id } },
      wireModelId: rawModel.id,
      emitUsageModelKey: false,
      extraHeaders,
      next: scope.next,
      scope,
    });
  },
});
