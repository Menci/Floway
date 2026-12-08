import { rawModelFor } from '../../../../models.ts';
import { copilotOpSpaces, type CopilotOpRequest } from '../../../space.ts';
import { optional, required, type Step } from '@floway-dev/pipeline';
import { isFastServiceTier } from '@floway-dev/protocols/common';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import {
  UPSTREAM_OP_SLUG,
  type UpstreamResponse,
  type UpstreamServices,
} from '@floway-dev/upstream';

type ResponsesOp = 'openaiResponses' | 'openaiResponsesCompact';

const openaiResponsesReasoningEffort = (body: CanonicalOpenAIResponsesPayload): string | undefined =>
  body.reasoning?.effort && body.reasoning.effort !== 'none' ? body.reasoning.effort : undefined;

export const createSelectVariantStage = <Op extends ResponsesOp>(
  op: Op,
): Step<CopilotOpRequest<Op>, UpstreamResponse<Op>, UpstreamServices> => {
  const space = copilotOpSpaces[op];
  return space.stage.step({
    name: `copilot:${UPSTREAM_OP_SLUG[op]}:select-variant`,
    request: {
      needs: { model: required, payload: required },
      provides: { 'copilot.rawModelId': required, 'copilot.headers': required },
    },
    response: {
      needs: { response: required },
      provides: { usageModelKey: optional },
    },
    execute: async (req, scope) => {
      // `service_tier` naming the accelerated lane — `priority`, or its
      // post-rename synonym `fast` — picks the family's `-fast` raw variant.
      // Copilot rejects the field itself with HTTP 400 `unsupported_value`
      // (stripped downstream), so the raw id is the only way to reach the lane.
      // Unlike Anthropic Messages there is no hard pre-check: OpenAI declines an
      // unavailable Fast mode silently and reports the tier it actually served,
      // and Copilot does the same.
      // https://github.com/openai/codex/issues/32191
      // https://learn.microsoft.com/en-sg/answers/questions/5921564/we-send-service-tier-priority-on-a-gpt-4-1-mini-gl
      const rawModel = rawModelFor(req.model, 'openaiResponses', {
        ...(op === 'openaiResponses'
          ? { reasoningEffort: openaiResponsesReasoningEffort(req.payload as CanonicalOpenAIResponsesPayload) }
          : {}),
        fast: isFastServiceTier(req.payload.service_tier),
      });

      const res = await scope.next({
        ...req,
        'copilot.rawModelId': rawModel.id,
        'copilot.headers': [],
      });
      if (rawModel.id !== req.model.upstreamModelId && res.response.ok) {
        return { ...res, usageModelKey: rawModel.id };
      }
      return res;
    },
  });
};
