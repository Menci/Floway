import { COMPACTION_TRIGGER } from '../../../../../compaction.ts';
import { rawModelFor } from '../../../../../models.ts';
import { dispatchCopilotHttp } from '../../../../common/lib/dispatch.ts';
import { deriveResponsesHeaders, prepareResponsesPayload } from '../../lib/payload.ts';
import { required } from '@floway-dev/pipeline';
import { isFastServiceTier } from '@floway-dev/protocols/common';
import {
  UPSTREAM_CLOSED_REQUEST,
  upstreamOpSpace,
} from '@floway-dev/upstream';

// Copilot has no native `/v1/responses/compact`, so compaction drives
// `/responses` with `stream: false` + a trailing `compaction_trigger` input
// item and decodes the `response.compaction` envelope in the terminal's scalar
// decoder using the prepared pre-trigger input passed on `req.payload`.
export const copilotOpenAIResponsesCompactDispatchRequestStage = upstreamOpSpace('openaiResponsesCompact').stage.step({
  name: 'copilot:openai-responses-compact:dispatch-request',
  request: {
    needs: UPSTREAM_CLOSED_REQUEST,
    provides: {
      payload: required,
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
    const rawModel = rawModelFor(req.model, 'openaiResponses', {
      fast: isFastServiceTier(req.payload.service_tier),
    });

    const prepared = await prepareResponsesPayload(
      req.payload,
      req.model.upstreamModelId,
      scope.services.imageProcessor,
    );
    const wireInput = [...prepared.input, COMPACTION_TRIGGER];
    // Derive headers on the post-trigger wire input so compaction turns are
    // classified as `x-initiator: agent`.
    const extraHeaders = deriveResponsesHeaders(wireInput);

    return await dispatchCopilotHttp({
      req: { ...req, payload: prepared },
      path: '/responses',
      body: {
        kind: 'json',
        value: {
          ...prepared,
          input: wireInput,
          stream: false,
          model: rawModel.id,
        },
      },
      wireModelId: rawModel.id,
      extraHeaders,
      next: scope.next,
      scope,
    });
  },
});
